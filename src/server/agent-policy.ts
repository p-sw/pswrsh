// What a grant lets an agent run without asking, and what it never lets it run.
// Pure functions, used by the gateway, the Next server and the consent form.
//
// Rules are a guard against mistakes and common prompt injection, not a security boundary:
// a shell offers endless ways to say the same thing. The boundary is the account on the
// target host. "always" approval is the strict setting: a person sees every command.

export type ApprovalMode = "none" | "matched" | "always";

export type GrantPolicy = {
  /** none: run without asking (deny rules still apply). matched: ask for commands an ask rule matches. always: ask for every command. */
  approval: ApprovalMode;
  /** Never run. */
  deny: string[];
  /** Run only after the owner approves (with approval "matched"). */
  ask: string[];
  /** Allows open_shell (a PTY). The host's authorized_keys line then needs "pty". */
  shell: boolean;
};

export const RULE_MAX = 200;
export const RULES_MAX = 100;
const STARS_MAX = 8;

export const DEFAULT_DENY = [
  "rm -rf /",
  "rm -rf /*",
  "rm -rf ~",
  "rm -rf ~/*",
  "rm -fr /",
  "mkfs*",
  "dd *of=/dev/*",
  "shutdown*",
  "reboot*",
  "poweroff*",
  "halt*",
  "init 0",
  "init 6",
  ":(){*",
];

export const DEFAULT_ASK = [
  "sudo *",
  "su",
  "su *",
  "doas *",
  "rm *",
  "mv *",
  "chmod *",
  "chown *",
  "sh",
  "sh *",
  "bash",
  "bash *",
  "zsh *",
  "eval *",
  "kill *",
  "pkill *",
  "killall *",
  "systemctl *",
  "service *",
  "docker *",
  "kubectl *",
  "git push*",
  "apt *",
  "apt-get *",
  "dnf *",
  "yum *",
  "pacman *",
  "pip install*",
  "npm install*",
  "crontab *",
  "iptables *",
  "ufw *",
  "passwd*",
  "useradd *",
  "userdel *",
  "usermod *",
];

export function defaultPolicy(): GrantPolicy {
  return { approval: "matched", deny: [...DEFAULT_DENY], ask: [...DEFAULT_ASK], shell: false };
}

function parseRules(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length > RULES_MAX) return null;
  const rules: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") return null;
    const rule = item.trim();
    if (!rule) continue;
    if (rule.length > RULE_MAX || /[\r\n\0]/.test(rule) || (rule.match(/\*/g)?.length ?? 0) > STARS_MAX) return null;
    if (!rules.includes(rule)) rules.push(rule);
  }
  return rules;
}

/** A policy from a request body. Missing means the defaults; anything malformed is null. */
export function parsePolicy(value: unknown): GrantPolicy | null {
  if (value === undefined || value === null) return defaultPolicy();
  if (typeof value !== "object" || Array.isArray(value)) return null;
  const input = value as Record<string, unknown>;
  const approval = input.approval ?? "matched";
  if (approval !== "none" && approval !== "matched" && approval !== "always") return null;
  const deny = input.deny === undefined ? [...DEFAULT_DENY] : parseRules(input.deny);
  const ask = input.ask === undefined ? [...DEFAULT_ASK] : parseRules(input.ask);
  if (!deny || !ask) return null;
  if (input.shell !== undefined && typeof input.shell !== "boolean") return null;
  return { approval, deny, ask, shell: input.shell === true };
}

/** Policies stored before this field existed behave like the defaults with no shell. */
export function storedPolicy(json: string | null | undefined): GrantPolicy {
  if (!json) return defaultPolicy();
  try {
    return parsePolicy(JSON.parse(json)) ?? defaultPolicy();
  } catch {
    return defaultPolicy();
  }
}

// --- Matching -----------------------------------------------------------------------------

const WRAPPERS = new Set(["env", "nohup", "time", "nice", "command", "exec", "builtin", "stdbuf", "xargs", "then", "do", "else", "!", "{"]);

/**
 * The simple commands in a command line: split at ; & | && || newlines, ( ) { } and
 * command substitution, with leading VAR=value assignments and wrappers such as env,
 * nohup or timeout removed. Quoting is not interpreted, so a separator inside quotes also
 * splits; that only ever adds segments to check.
 */
export function commandSegments(command: string): string[] {
  const parts = command.split(/\$\(|`|&&|\|\||[;&|\n\r()]|\bthen\b|\bdo\b/);
  const segments: string[] = [];
  for (const part of parts) {
    let words = part.trim().split(/\s+/).filter(Boolean);
    for (;;) {
      if (words.length === 0) break;
      const [first] = words;
      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(first) || WRAPPERS.has(first)) {
        words = words.slice(1);
        continue;
      }
      if (first === "timeout" && words.length > 1) {
        words = words.slice(2);
        continue;
      }
      break;
    }
    if (words.length === 0) continue;
    // A path to a program counts as the program: /usr/bin/sudo -> sudo.
    words[0] = words[0].replace(/^.*\//, "") || words[0];
    segments.push(words.join(" "));
  }
  return segments;
}

function compile(rule: string) {
  const escaped = rule.split("*").map((piece) => piece.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s+"));
  return new RegExp(`^${escaped.join(".*")}$`, "s");
}

/** The first rule that matches any segment of the command, or null. */
export function matchRule(command: string, rules: string[]): string | null {
  const segments = commandSegments(command);
  for (const rule of rules) {
    const pattern = compile(rule);
    if (segments.some((segment) => pattern.test(segment)) || pattern.test(command.trim())) return rule;
  }
  return null;
}

export type Verdict = { action: "run" } | { action: "ask"; rule: string | null } | { action: "deny"; rule: string };

export function judge(policy: GrantPolicy, command: string): Verdict {
  const denied = matchRule(command, policy.deny);
  if (denied) return { action: "deny", rule: denied };
  if (policy.approval === "always") return { action: "ask", rule: null };
  if (policy.approval === "matched") {
    const asked = matchRule(command, policy.ask);
    if (asked) return { action: "ask", rule: asked };
  }
  return { action: "run" };
}
