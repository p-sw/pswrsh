// What a grant lets an agent run. Pure functions, used by the gateway, the Next server and
// the consent form.
//
// Default deny: a command runs only if every simple command in it matches the allow or ask
// list, and none matches the deny list. A line the allow list covers runs right away; one
// that touches the ask list goes to the risk review (gateway/risk.mts), which refuses it,
// asks the owner, or lets it run.
//
// Rules are a guard against mistakes and common prompt injection, not a security boundary:
// a shell offers endless ways to say the same thing. The boundary is the account on the
// target host.

export type GrantPolicy = {
  /** Never run. Checked first. */
  deny: string[];
  /** Decided by the risk review: refused, asked, or run. The owner is asked if it cannot run. */
  ask: string[];
  /** Runs without asking and without the risk review. Keep it to harmless commands. */
  allow: string[];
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
  "rm *",
  "mv *",
  "cp *",
  "mkdir *",
  "touch *",
  "ln *",
  "chmod *",
  "chown *",
  "tee *",
  "sed *",
  "find *",
  "tar *",
  "curl *",
  "wget *",
  "kill *",
  "pkill *",
  "systemctl start *",
  "systemctl stop *",
  "systemctl restart *",
  "systemctl reload *",
  "systemctl enable *",
  "systemctl disable *",
  "docker start *",
  "docker stop *",
  "docker restart *",
  "docker compose *",
  "git pull*",
  "git fetch*",
  "git checkout *",
  "git switch *",
  "apt *",
  "apt-get *",
  "dnf *",
  "yum *",
  "npm *",
  "pnpm *",
  "pip install *",
  "crontab -l",
];

export const DEFAULT_ALLOW = [
  "ls",
  "ls *",
  "pwd",
  "cd",
  "cd *",
  "whoami",
  "id",
  "hostname",
  "uname *",
  "uptime",
  "date",
  "sleep *",
  "echo *",
  "cat *",
  "head *",
  "tail *",
  "wc *",
  "grep *",
  "sort *",
  "uniq *",
  "cut *",
  "stat *",
  "file *",
  "which *",
  "df *",
  "du *",
  "free *",
  "ps *",
  "ss *",
  "ip a",
  "ip addr*",
  "ip route*",
  "lsblk*",
  "journalctl *",
  "systemctl status*",
  "systemctl is-active *",
  "systemctl list-units*",
  "docker ps*",
  "docker logs *",
  "docker images*",
  "git status*",
  "git log*",
  "git diff*",
  "git show*",
  "git branch",
];

export function defaultPolicy(): GrantPolicy {
  return { deny: [...DEFAULT_DENY], ask: [...DEFAULT_ASK], allow: [...DEFAULT_ALLOW], shell: false };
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
  const deny = input.deny === undefined ? [...DEFAULT_DENY] : parseRules(input.deny);
  const ask = input.ask === undefined ? [...DEFAULT_ASK] : parseRules(input.ask);
  const allow = input.allow === undefined ? [...DEFAULT_ALLOW] : parseRules(input.allow);
  if (!deny || !ask || !allow) return null;
  if (input.shell !== undefined && typeof input.shell !== "boolean") return null;
  return { deny, ask, allow, shell: input.shell === true };
}

/** A stored policy. Anything unreadable falls back to the defaults with no shell. */
export function storedPolicy(json: string | null | undefined): GrantPolicy {
  if (!json) return defaultPolicy();
  try {
    const value = JSON.parse(json) as Record<string, unknown>;
    // Unknown keys from older drafts (such as "approval") are dropped.
    return parsePolicy({ deny: value.deny, ask: value.ask, allow: value.allow, shell: value.shell }) ?? defaultPolicy();
  } catch {
    return defaultPolicy();
  }
}

// --- Matching -----------------------------------------------------------------------------

const WRAPPERS = new Set(["env", "nohup", "time", "nice", "command", "exec", "builtin", "stdbuf", "xargs", "then", "do", "else", "!", "{"]);

/**
 * The simple commands in a command line: split at ; & | && || newlines, ( ) and
 * command substitution, with leading VAR=value assignments and wrappers such as env,
 * nohup or timeout removed. Quoting is not interpreted, so a separator inside quotes also
 * splits; that only ever adds segments to check.
 */
export function commandSegments(command: string): string[] {
  const parts = command.split(/\$\(|`|&&|\|\||[;|\n\r()]|(?<!>)&(?!>)|\bthen\b|\bdo\b/);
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

/**
 * Writes to a file: "> file" or ">> file", but not "2>&1" or "> /dev/null". Quoting is not
 * interpreted, so a ">" inside quotes also counts; that only ever makes a command stricter.
 */
export function writesFile(segment: string) {
  return /\d*>>?/.test(segment.replace(/\d*>>?\s*(&\d+|\/dev\/null\b)/g, ""));
}

export type Action = "allow" | "ask" | "deny";
export type Verdict = { action: Action; rule: string | null; /** The simple command no list covers, for a default deny. */ unlisted?: string };

const RANK: Record<Action, number> = { allow: 0, ask: 1, deny: 2 };

/** The stricter of two actions. */
export function stricter(a: Action, b: Action): Action {
  return RANK[a] >= RANK[b] ? a : b;
}

/**
 * The rules' answer for a command line. Deny rules match any simple command or the whole
 * line. Every simple command must then match the ask or allow list (ask wins when both do);
 * one that matches neither denies the whole line. An allowed command that writes to a file
 * is asked about instead. A line with no simple command left (only "env", say) is asked.
 */
export function judge(policy: GrantPolicy, command: string): Verdict {
  const denied = matchRule(command, policy.deny);
  if (denied) return { action: "deny", rule: denied };
  const segments = commandSegments(command);
  if (segments.length === 0) return { action: "ask", rule: null };
  let verdict: Verdict = { action: "allow", rule: null };
  for (const segment of segments) {
    const asked = policy.ask.find((rule) => compile(rule).test(segment));
    if (asked) {
      if (verdict.action === "allow") verdict = { action: "ask", rule: asked };
      continue;
    }
    const allowed = policy.allow.find((rule) => compile(rule).test(segment));
    if (!allowed) return { action: "deny", rule: null, unlisted: segment };
    if (writesFile(segment) && verdict.action === "allow") verdict = { action: "ask", rule: allowed };
  }
  return verdict;
}
