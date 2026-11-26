// Agent runs: one row per time an agent took a task. The backlog source keeps
// the task; this table keeps which BB thread works on it and what the agent
// reported. `src` keeps runs of the local and the HTTP source apart.
import type Database from "better-sqlite3";
import type { Evidence, Run, RunState, Wait } from "../contract";

export const RUN_MIGRATIONS = [
  `CREATE TABLE IF NOT EXISTS runs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    task_id INTEGER NOT NULL,
    thread_id TEXT,
    state TEXT NOT NULL,
    provider_id TEXT NOT NULL,
    model TEXT NOT NULL,
    reasoning_level TEXT,
    model_label TEXT NOT NULL,
    why TEXT NOT NULL,
    source TEXT NOT NULL,
    question TEXT,
    question_done TEXT,
    interaction INTEGER NOT NULL DEFAULT 0,
    options TEXT NOT NULL DEFAULT '[]',
    note TEXT,
    summary TEXT,
    evidence TEXT NOT NULL DEFAULT '[]',
    started_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    finished_at INTEGER,
    seen INTEGER NOT NULL DEFAULT 1
  )`,
  `CREATE INDEX IF NOT EXISTS runs_task ON runs(task_id, id)`,
  `CREATE INDEX IF NOT EXISTS runs_thread ON runs(thread_id)`,
  `ALTER TABLE runs ADD COLUMN ask_deadline INTEGER`,
  `ALTER TABLE runs ADD COLUMN ask_default TEXT`,
  `ALTER TABLE runs ADD COLUMN wait TEXT`,
  `ALTER TABLE runs ADD COLUMN helper_thread_id TEXT`,
  `ALTER TABLE runs ADD COLUMN helper_label TEXT`,
  `CREATE INDEX IF NOT EXISTS runs_helper ON runs(helper_thread_id)`,
  `ALTER TABLE runs ADD COLUMN src TEXT NOT NULL DEFAULT 'local'`,
];

interface RunRow {
  id: number;
  task_id: number;
  thread_id: string | null;
  state: RunState;
  provider_id: string;
  model: string;
  reasoning_level: string | null;
  model_label: string;
  why: string;
  source: "manual" | "autopilot";
  question: string | null;
  question_done: string | null;
  interaction: number;
  ask_deadline: number | null;
  ask_default: string | null;
  wait: string | null;
  helper_thread_id: string | null;
  helper_label: string | null;
  options: string;
  note: string | null;
  summary: string | null;
  evidence: string;
  started_at: number;
  updated_at: number;
  finished_at: number | null;
  seen: number;
  src: string;
}

function parseList<T>(raw: string): T[] {
  try {
    const v: unknown = JSON.parse(raw);
    return Array.isArray(v) ? (v as T[]) : [];
  } catch {
    return [];
  }
}

function parseWait(raw: string | null): Wait | null {
  if (raw === null) return null;
  try {
    const v = JSON.parse(raw) as Wait;
    return typeof v === "object" && v !== null && typeof v.on === "string" ? v : null;
  } catch {
    return null;
  }
}

function toRun(r: RunRow): Run {
  return {
    id: r.id,
    taskId: r.task_id,
    threadId: r.thread_id,
    state: r.state,
    providerId: r.provider_id,
    model: r.model,
    reasoningLevel: r.reasoning_level,
    modelLabel: r.model_label,
    why: r.why,
    source: r.source,
    question: r.question,
    questionDone: r.question_done,
    interaction: r.interaction === 1,
    askDeadline: r.ask_deadline ?? null,
    askDefault: r.ask_default ?? null,
    wait: parseWait(r.wait),
    helperThreadId: r.helper_thread_id ?? null,
    helperLabel: r.helper_label ?? null,
    options: parseList<string>(r.options).filter((o) => typeof o === "string"),
    note: r.note,
    summary: r.summary,
    evidence: parseList<Evidence>(r.evidence),
    startedAt: r.started_at,
    updatedAt: r.updated_at,
    finishedAt: r.finished_at,
    seen: r.seen === 1,
    src: r.src,
  };
}

export interface NewRun {
  taskId: number;
  providerId: string;
  model: string;
  reasoningLevel: string | null;
  modelLabel: string;
  why: string;
  source: "manual" | "autopilot";
}

export interface RunPatch {
  threadId?: string | null;
  state?: RunState;
  question?: string | null;
  questionDone?: string | null;
  interaction?: boolean;
  askDeadline?: number | null;
  askDefault?: string | null;
  wait?: Wait | null;
  helperThreadId?: string | null;
  helperLabel?: string | null;
  options?: string[];
  note?: string | null;
  summary?: string | null;
  evidence?: Evidence[];
  finishedAt?: number | null;
  seen?: boolean;
}

export class RunStore {
  /** The backlog source whose tasks the board shows now. */
  scope = "local";

  constructor(private readonly db: Database.Database) {}

  create(input: NewRun, now = Date.now()): Run {
    const info = this.db
      .prepare(
        `INSERT INTO runs (task_id, state, provider_id, model, reasoning_level, model_label, why, source, started_at, updated_at, seen, src)
         VALUES (?, 'running', ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`,
      )
      .run(
        input.taskId,
        input.providerId,
        input.model,
        input.reasoningLevel,
        input.modelLabel,
        input.why,
        input.source,
        now,
        now,
        this.scope,
      );
    return this.get(Number(info.lastInsertRowid))!;
  }

  get(id: number): Run | null {
    const row = this.db.prepare(`SELECT * FROM runs WHERE id = ?`).get(id) as RunRow | undefined;
    return row === undefined ? null : toRun(row);
  }

  remove(id: number): void {
    this.db.prepare(`DELETE FROM runs WHERE id = ?`).run(id);
  }

  removeForTask(taskId: number, src = this.scope): void {
    this.db.prepare(`DELETE FROM runs WHERE task_id = ? AND src = ?`).run(taskId, src);
  }

  latestForTask(taskId: number, src = this.scope): Run | null {
    const row = this.db
      .prepare(`SELECT * FROM runs WHERE task_id = ? AND src = ? ORDER BY id DESC LIMIT 1`)
      .get(taskId, src) as RunRow | undefined;
    return row === undefined ? null : toRun(row);
  }

  forTask(taskId: number): Run[] {
    return (
      this.db
        .prepare(`SELECT * FROM runs WHERE task_id = ? AND src = ? ORDER BY id DESC LIMIT 20`)
        .all(taskId, this.scope) as RunRow[]
    ).map(toRun);
  }

  /** Whether this run is its task's newest one, in its own source. */
  isLatest(run: Run): boolean {
    return this.latestForTask(run.taskId, run.src)?.id === run.id;
  }

  /** The newest run per task of the current source, for every task that ever had one. */
  latestByTask(): Map<number, Run> {
    const rows = this.db
      .prepare(
        `SELECT r.* FROM runs r JOIN (SELECT task_id, MAX(id) AS id FROM runs WHERE src = ? GROUP BY task_id) m ON m.id = r.id`,
      )
      .all(this.scope) as RunRow[];
    return new Map(rows.map((r) => [r.task_id, toRun(r)]));
  }

  byHelperThread(threadId: string): Run | null {
    const row = this.db
      .prepare(`SELECT * FROM runs WHERE helper_thread_id = ? ORDER BY id DESC LIMIT 1`)
      .get(threadId) as RunRow | undefined;
    return row === undefined ? null : toRun(row);
  }

  byThread(threadId: string): Run | null {
    const row = this.db
      .prepare(`SELECT * FROM runs WHERE thread_id = ? ORDER BY id DESC LIMIT 1`)
      .get(threadId) as RunRow | undefined;
    return row === undefined ? null : toRun(row);
  }

  inStates(states: readonly RunState[]): Run[] {
    const marks = states.map(() => "?").join(",");
    return (
      this.db.prepare(`SELECT * FROM runs WHERE state IN (${marks})`).all(...states) as RunRow[]
    ).map(toRun);
  }

  countStartedSince(sinceMs: number, source: "manual" | "autopilot"): number {
    const row = this.db
      .prepare(`SELECT COUNT(*) AS n FROM runs WHERE started_at >= ? AND source = ? AND src = ?`)
      .get(sinceMs, source, this.scope) as { n: number };
    return row.n;
  }

  update(id: number, patch: RunPatch, now = Date.now()): Run | null {
    const sets: string[] = ["updated_at = ?"];
    const values: unknown[] = [now];
    const map: [keyof RunPatch, string, (v: never) => unknown][] = [
      ["threadId", "thread_id", (v) => v],
      ["state", "state", (v) => v],
      ["question", "question", (v) => v],
      ["questionDone", "question_done", (v) => v],
      ["interaction", "interaction", (v) => ((v as boolean) ? 1 : 0)],
      ["askDeadline", "ask_deadline", (v) => v],
      ["askDefault", "ask_default", (v) => v],
      ["wait", "wait", (v) => (v === null ? null : JSON.stringify(v))],
      ["helperThreadId", "helper_thread_id", (v) => v],
      ["helperLabel", "helper_label", (v) => v],
      ["options", "options", (v) => JSON.stringify(v)],
      ["note", "note", (v) => v],
      ["summary", "summary", (v) => v],
      ["evidence", "evidence", (v) => JSON.stringify(v)],
      ["finishedAt", "finished_at", (v) => v],
      ["seen", "seen", (v) => ((v as boolean) ? 1 : 0)],
    ];
    for (const [key, column, encode] of map) {
      if (patch[key] !== undefined) {
        sets.push(`${column} = ?`);
        values.push(encode(patch[key] as never));
      }
    }
    this.db.prepare(`UPDATE runs SET ${sets.join(", ")} WHERE id = ?`).run(...values, id);
    return this.get(id);
  }
}
