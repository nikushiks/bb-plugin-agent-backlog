// Pure board logic shared by the server and the app: lanes, order, and the
// rule that picks a model for a task. No I/O here.
import type { HubStatus, Lane, ModelChoice, Run, Task } from "../contract";

export const LANE_META: Record<
  Lane,
  { title: string; hint: string; tone: "muted" | "work" | "attention" | "wait" | "success" }
> = {
  queue: { title: "Queue", hint: "Ready to hand to an agent", tone: "muted" },
  work: { title: "In progress", hint: "Agents and people at work", tone: "work" },
  me: { title: "Needs you", hint: "A question or a result to check", tone: "attention" },
  others: { title: "Waiting on others", hint: "A reply or an event", tone: "wait" },
  done: { title: "Done", hint: "Closed in the last 7 days", tone: "success" },
};

/** Run states in which an agent still owns the task. */
export const ACTIVE_RUN_STATES = new Set([
  "running",
  "asking_agent",
  "waiting",
  "needs_you",
  "check",
  "review",
]);

/** Where a task sits on the board: the backlog status first, then the agent's state. */
export function laneOf(status: HubStatus, run: Pick<Run, "state"> | null): Lane {
  if (status === "done") return "done";
  if (run !== null) {
    switch (run.state) {
      case "needs_you":
      case "check":
      case "review":
      case "failed":
        return "me";
      case "running":
      case "asking_agent":
        return "work";
      case "waiting":
        return "others";
      default:
        break;
    }
  }
  if (status === "doing") return "work";
  if (status === "waiting") return "others";
  return "queue";
}

const PRIORITY_ORDER: Record<string, number> = { high: 0, medium: 1, none: 2, low: 3 };

export function priorityOrder(p: Task["priority"]): number {
  return PRIORITY_ORDER[p ?? "none"] ?? 2;
}

function dueKey(due: string | null): string {
  return due ?? "9999-12-31";
}

/** The order cards take inside each lane. */
export function compareInLane(lane: Lane, a: Task, b: Task): number {
  switch (lane) {
    case "queue":
      return (
        priorityOrder(a.priority) - priorityOrder(b.priority) ||
        dueKey(a.due).localeCompare(dueKey(b.due)) ||
        (a.rank ?? 1e9) - (b.rank ?? 1e9) ||
        b.id - a.id
      );
    case "work":
      return (b.run?.startedAt ?? 0) - (a.run?.startedAt ?? 0) || b.id - a.id;
    case "me":
      // Oldest question first: it has waited longest.
      return (a.run?.updatedAt ?? 0) - (b.run?.updatedAt ?? 0) || a.id - b.id;
    case "others":
      return dueKey(a.due).localeCompare(dueKey(b.due)) || b.id - a.id;
    case "done":
      return (b.doneAt ?? "").localeCompare(a.doneAt ?? "") || b.id - a.id;
  }
}

// ---- Model rules ---------------------------------------------------------

export interface ModelRule {
  key: string;
  label: string;
  providerId: string;
  model: string;
  reasoningLevel: string | null;
  when: { priority?: string[]; tags?: string[]; keywords?: string[] };
}

export const DEFAULT_RULES: ModelRule[] = [
  {
    key: "important",
    label: "Important",
    providerId: "claude-code",
    model: "claude-opus-5-5",
    reasoningLevel: "xhigh",
    when: { priority: ["high"], tags: ["important", "strategy"] },
  },
  {
    key: "code",
    label: "Code",
    providerId: "claude-code",
    model: "claude-opus-5-5",
    reasoningLevel: "high",
    when: {
      keywords: ["code", "bug", "deploy", "api", "script", "plugin", "github", "website", "refactor", "test"],
    },
  },
  {
    key: "default",
    label: "Regular",
    providerId: "claude-code",
    model: "claude-sonnet-5-5",
    reasoningLevel: "high",
    when: {},
  },
];

const MODEL_LABELS: Record<string, string> = {
  "claude-opus-5-5": "Opus 5.5",
  "claude-sonnet-5-5": "Sonnet 5.5",
  "claude-haiku-5-5": "Haiku 5.5",
  "claude-fable-5-2": "Fable 5.2",
  "gpt-6.2-sol": "GPT-6.2 Sol",
  "gpt-6.1-sol": "GPT-6.1 Sol",
  "gpt-6.1-terra": "GPT-6.1 Terra",
  "gpt-6-luna": "GPT-6 Luna",
};

export function modelLabel(model: string): string {
  return MODEL_LABELS[model] ?? model.replace(/^.*\//, "");
}

const PRIORITY_EN: Record<string, string> = {
  high: "high",
  medium: "medium",
  low: "low",
};

/** The first rule that matches the task, with the reason in plain words. */
export function pickModel(
  task: Pick<Task, "title" | "notes" | "doneWhen" | "priority" | "tags">,
  rules: readonly ModelRule[],
): ModelChoice {
  const text = ` ${task.title} ${task.doneWhen ?? ""} ${task.notes ?? ""} `.toLowerCase();
  for (const rule of rules) {
    const reasons: string[] = [];
    const w = rule.when;
    if (task.priority !== null && w.priority?.includes(task.priority)) {
      reasons.push(`${PRIORITY_EN[task.priority] ?? task.priority} priority`);
    }
    const tag = task.tags.find((t) => w.tags?.includes(t.toLowerCase()));
    if (tag !== undefined) reasons.push(`tag ${tag}`);
    const word = w.keywords?.find((k) => wordIn(text, k));
    if (word !== undefined) reasons.push(`mentions “${word}”`);
    const isCatchAll = !w.priority?.length && !w.tags?.length && !w.keywords?.length;
    if (reasons.length > 0 || isCatchAll) {
      return {
        key: rule.key,
        label: rule.label,
        providerId: rule.providerId,
        model: rule.model,
        reasoningLevel: rule.reasoningLevel,
        modelLabel: modelLabel(rule.model),
        why: reasons.length > 0 ? reasons.join(", ") : "no special signs",
      };
    }
  }
  const last = DEFAULT_RULES[DEFAULT_RULES.length - 1]!;
  return {
    key: last.key,
    label: last.label,
    providerId: last.providerId,
    model: last.model,
    reasoningLevel: last.reasoningLevel,
    modelLabel: modelLabel(last.model),
    why: "no special signs",
  };
}

export function wordIn(text: string, word: string): boolean {
  const w = word.trim().toLowerCase();
  if (w === "") return false;
  // Short Latin words (api, pr) must stand alone; Cyrillic stems match inside words.
  if (/^[a-z0-9]{1,4}$/.test(w)) {
    return new RegExp(`(^|[^a-z0-9])${w}([^a-z0-9]|$)`).test(text);
  }
  return text.includes(w);
}

/** Allow only http(s) URLs so unsafe schemes (e.g. javascript:, data:) never reach anchor tags. */
export function safeHttpUrl(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (trimmed === "") return null;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? trimmed : null;
  } catch {
    return null;
  }
}

export function parseRules(raw: string): ModelRule[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed) || parsed.length === 0) return DEFAULT_RULES;
    const rules = parsed.filter(
      (r): r is ModelRule =>
        typeof r === "object" &&
        r !== null &&
        typeof (r as ModelRule).key === "string" &&
        typeof (r as ModelRule).providerId === "string" &&
        typeof (r as ModelRule).model === "string",
    );
    return rules.length > 0
      ? rules.map((r) => ({
          ...r,
          label: typeof r.label === "string" ? r.label : r.key,
          reasoningLevel: typeof r.reasoningLevel === "string" ? r.reasoningLevel : null,
          when: typeof r.when === "object" && r.when !== null ? r.when : {},
        }))
      : DEFAULT_RULES;
  } catch {
    return DEFAULT_RULES;
  }
}

// ---- Dates ---------------------------------------------------------------

/** Today as YYYY-MM-DD in the machine's local time. */
export function todayIso(now = new Date()): string {
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

export function formatDay(iso: string | null): string {
  if (iso === null) return "";
  const [y, m, d] = iso.slice(0, 10).split("-").map(Number);
  if (!y || !m || !d) return iso;
  return `${MONTHS[m - 1]} ${d}`;
}

/** "Dec 1", "today", "3d overdue" for a due day. */
export function dueText(due: string | null, today = todayIso()): string {
  if (due === null) return "";
  if (due === today) return "due today";
  if (due < today) {
    const days = Math.round((Date.parse(today) - Date.parse(due)) / 86_400_000);
    return `${days}d overdue`;
  }
  return `due ${formatDay(due)}`;
}

export function elapsed(fromMs: number, now = Date.now()): string {
  const min = Math.max(0, Math.round((now - fromMs) / 60_000));
  if (min < 1) return "just now";
  if (min < 60) return `${min} min`;
  const h = Math.floor(min / 60);
  if (h < 24) return `${h} h ${min % 60} min`;
  return `${Math.floor(h / 24)} d`;
}
