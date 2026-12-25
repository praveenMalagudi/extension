import {
  AgentUsageTotal,
  SessionUsage,
  TokenUsage,
  TurnUsage,
  UsageAgent,
} from "./types";

/** Display order of the agents whose usage is tracked. */
export const USAGE_AGENTS: UsageAgent[] = ["claude", "codex"];

export const AGENT_NAME: Record<UsageAgent, string> = {
  claude: "Claude Code",
  codex: "Codex",
};

/** Short name for tight spots such as tree row descriptions. */
export const AGENT_SHORT_NAME: Record<UsageAgent, string> = {
  claude: "Claude",
  codex: "Codex",
};

export function emptyUsage(): TokenUsage {
  return { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, requests: 0 };
}

export function addUsage(into: TokenUsage, usage: TokenUsage): void {
  into.input += usage.input;
  into.cacheRead += usage.cacheRead;
  into.cacheWrite += usage.cacheWrite;
  into.output += usage.output;
  into.requests += usage.requests;
}

/** Add one turn to a session's per-agent totals. */
export function addTurnUsage(
  totals: SessionUsage,
  agent: UsageAgent,
  usage: TokenUsage,
): void {
  const total: AgentUsageTotal = (totals[agent] ??= { ...emptyUsage(), turns: 0 });
  addUsage(total, usage);
  total.turns++;
}

/** Deep copy, so live numbers can be added without touching stored totals. */
export function cloneSessionUsage(usage: SessionUsage | undefined): SessionUsage {
  const copy: SessionUsage = {};
  for (const agent of USAGE_AGENTS) {
    const total = usage?.[agent];
    if (total) {
      copy[agent] = { ...total };
    }
  }
  return copy;
}

/** Everything sent to the model: fresh input plus cache reads and writes. */
export function inputTokens(usage: TokenUsage): number {
  return usage.input + usage.cacheRead + usage.cacheWrite;
}

export function totalTokens(usage: TokenUsage): number {
  return inputTokens(usage) + usage.output;
}

/** 950 → "950", 12 345 → "12.3k", 1 234 567 → "1.23M". */
export function formatTokens(count: number): string {
  const units = ["", "k", "M", "B"];
  let value = Math.max(0, count);
  let unit = 0;
  while (value >= 999.5 && unit < units.length - 1) {
    value /= 1000;
    unit++;
  }
  if (unit === 0) {
    return String(Math.round(value));
  }
  const digits = value < 10 ? 2 : value < 100 ? 1 : 0;
  return `${Number(value.toFixed(digits))}${units[unit]}`;
}

/** "1.2M in · 8.4k out" — the one-line form used in rows and headers. */
export function usageSummary(usage: TokenUsage): string {
  return `${formatTokens(inputTokens(usage))} in · ${formatTokens(usage.output)} out`;
}

/** A usage breakdown as label and number. */
export function usageRows(usage: TokenUsage): [string, string][] {
  const exact = (n: number) => n.toLocaleString("en-US");
  return [
    ["Total tokens", exact(totalTokens(usage))],
    ["Fresh input", exact(usage.input)],
    ["Cache read", exact(usage.cacheRead)],
    ["Cache write", exact(usage.cacheWrite)],
    ["Output (incl. reasoning)", exact(usage.output)],
    ["Model requests", exact(usage.requests)],
  ];
}

export const PARTIAL_TURN_NOTE =
  "The turn was too long to read completely: these are lower bounds.";

/** Full breakdown, one fact per line, for tooltips. */
export function usageBreakdown(
  usage: TokenUsage & Partial<Pick<TurnUsage, "models" | "partial">>,
): string[] {
  const lines = usageRows(usage).map(([label, count]) => `${label}: ${count}`);
  if (usage.models?.length) {
    lines.push(`Model${usage.models.length === 1 ? "" : "s"}: ${usage.models.join(", ")}`);
  }
  if (usage.partial) {
    lines.push(PARTIAL_TURN_NOTE);
  }
  return lines;
}
