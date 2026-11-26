// Where tasks live. «local» keeps them in the plugin's own database; «http»
// reads and writes a Backlog API (GET /, GET /tasks, GET/PATCH/DELETE
// /tasks/:id, POST /tasks, POST /tasks/:id/comments). Server only: the API
// key never reaches the app or the logs.
import { readFile } from "node:fs/promises";
import type Database from "better-sqlite3";
import type { HubStatus } from "../contract";

export interface SourceTask {
  id: number;
  title: string;
  owner_email: string | null;
  status: HubStatus;
  due: string | null;
  done_when: string | null;
  notes: string | null;
  links: { url: string; label?: string | null }[] | null;
  tags: string[] | null;
  rank: number | null;
  created_at: string;
  updated_at: string;
  done_at: string | null;
  origin: string | null;
  origin_date: string | null;
  priority: "high" | "medium" | "low" | null;
  comment_count: number | null;
}

export interface SourceMeta {
  me: { email: string; name: string };
  people: { email: string; name: string }[];
  tags: { id: string; name: string; color?: string | null }[];
}

export interface SourceEvent {
  id: number;
  kind: string;
  actor_email: string | null;
  via: string | null;
  text: string | null;
  at: string;
}

export interface TaskFields {
  title?: string;
  status?: HubStatus;
  due?: string | null;
  done_when?: string | null;
  notes?: string | null;
  priority?: "high" | "medium" | "low" | null;
  tags?: string[];
}

export interface BacklogSource {
  readonly kind: "local" | "http";
  meta(): Promise<SourceMeta>;
  /** Every open task plus the ones done in the last week. */
  tasks(): Promise<SourceTask[]>;
  task(id: number): Promise<{ task: SourceTask; events: SourceEvent[] }>;
  create(fields: TaskFields & { title: string }): Promise<SourceTask>;
  patch(id: number, fields: TaskFields): Promise<SourceTask>;
  remove(id: number): Promise<void>;
  comment(id: number, text: string): Promise<void>;
}

export class SourceError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly retryAfterMs: number | null = null,
  ) {
    super(message);
    this.name = "SourceError";
  }
}

// ---- HTTP -------------------------------------------------------------------

export interface HttpConfig {
  url: string;
  key: string;
}

export interface HttpSettings {
  apiUrl: string;
  apiPath: string;
  apiKey: string | undefined;
  envFile: string;
  envUrlVar: string;
  envKeyVar: string;
}

/** Resolve the API base URL and key: direct settings first, else the dotenv file. */
export async function resolveHttpConfig(s: HttpSettings): Promise<HttpConfig> {
  let url = s.apiUrl.trim();
  let key = s.apiKey?.trim() ?? "";
  if ((!url || !key) && s.envFile.trim()) {
    let text: string;
    try {
      text = await readFile(s.envFile.trim(), "utf8");
    } catch {
      throw new SourceError(`Cannot read the env file set in the plugin settings`, 0);
    }
    const env = new Map<string, string>();
    for (const line of text.split(/\r?\n/)) {
      const m = /^\s*(?:export\s+)?([A-Za-z0-9_]+)\s*=\s*(.*)$/.exec(line);
      if (m === null) continue;
      let value = (m[2] ?? "").trim();
      const quoted = /^(['"])(.*)\1(?:\s+#.*)?$/.exec(value);
      if (quoted !== null) value = quoted[2] ?? "";
      else value = value.replace(/\s+#.*$/, "").trim();
      env.set(m[1]!, value);
    }
    url ||= (env.get(s.envUrlVar.trim()) ?? "").trim();
    key ||= (env.get(s.envKeyVar.trim()) ?? "").trim();
  }
  if (!url || !key) {
    throw new SourceError("The Backlog API needs a URL and a key: set them in the plugin settings", 0);
  }
  if (!/^https?:\/\//i.test(url)) {
    throw new SourceError("The Backlog API URL must start with http:// or https://", 0);
  }
  const rawPath = s.apiPath.trim().replace(/\/+$/, "");
  const apiPath = rawPath === "" ? "" : rawPath.startsWith("/") ? rawPath : `/${rawPath}`;
  return { url: `${url.replace(/\/+$/, "")}${apiPath}`, key };
}

/** Many APIs cap requests in flight per key: keep 2 and retry a 429. */
const MAX_IN_FLIGHT = 2;
const RETRIES_ON_429 = 3;

export class HttpSource implements BacklogSource {
  readonly kind = "http" as const;
  private active = 0;
  private readonly queue: (() => void)[] = [];

  constructor(private readonly config: () => Promise<HttpConfig>) {}

  private async slot<T>(fn: () => Promise<T>): Promise<T> {
    if (this.active >= MAX_IN_FLIGHT) await new Promise<void>((resolve) => this.queue.push(resolve));
    this.active += 1;
    try {
      return await fn();
    } finally {
      this.active -= 1;
      this.queue.shift()?.();
    }
  }

  private async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await this.slot(() => this.once<T>(method, path, body));
      } catch (error) {
        if (!(error instanceof SourceError) || error.status !== 429 || attempt >= RETRIES_ON_429) throw error;
        const wait = Math.min(Math.max(error.retryAfterMs ?? 1000 * (attempt + 1), 500), 8000);
        await new Promise((resolve) => setTimeout(resolve, wait));
      }
    }
  }

  private async once<T>(method: string, path: string, body?: unknown): Promise<T> {
    const { url, key } = await this.config();
    const res = await fetch(`${url}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${key}`,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    });
    const text = await res.text();
    if (!res.ok) {
      let message = text.slice(0, 300);
      try {
        const parsed = JSON.parse(text) as { error?: { message?: string; code?: string } | string };
        message =
          typeof parsed.error === "string" ? parsed.error : (parsed.error?.message ?? parsed.error?.code ?? message);
      } catch {
        // keep the raw text
      }
      const retryAfter = Number(res.headers.get("retry-after"));
      throw new SourceError(
        `${method} ${path}: ${res.status} ${message}`,
        res.status,
        Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : null,
      );
    }
    return (text === "" ? {} : JSON.parse(text)) as T;
  }

  async meta(): Promise<SourceMeta> {
    const m = await this.request<Partial<SourceMeta>>("GET", "");
    return {
      me: m.me ?? { email: "me", name: "You" },
      people: m.people ?? [],
      tags: m.tags ?? [],
    };
  }

  async tasks(): Promise<SourceTask[]> {
    // One call per status, so a cap on one list never hides another.
    const lists: SourceTask[][] = [];
    for (const q of ["status=todo", "status=doing", "status=waiting", "status=done&done_days=7"]) {
      lists.push((await this.request<{ tasks: SourceTask[] }>("GET", `/tasks?scope=all&${q}`)).tasks);
    }
    const byId = new Map<number, SourceTask>();
    for (const list of lists) for (const t of list) byId.set(t.id, t);
    return [...byId.values()];
  }

  task(id: number): Promise<{ task: SourceTask; events: SourceEvent[] }> {
    return this.request("GET", `/tasks/${id}`);
  }

  async create(fields: TaskFields & { title: string }): Promise<SourceTask> {
    return (await this.request<{ task: SourceTask }>("POST", "/tasks", fields)).task;
  }

  async patch(id: number, fields: TaskFields): Promise<SourceTask> {
    return (await this.request<{ task: SourceTask }>("PATCH", `/tasks/${id}`, fields)).task;
  }

  async remove(id: number): Promise<void> {
    await this.request("DELETE", `/tasks/${id}`);
  }

  async comment(id: number, text: string): Promise<void> {
    await this.request("POST", `/tasks/${id}/comments`, { text });
  }
}

// ---- Local --------------------------------------------------------------------

export const LOCAL_MIGRATIONS = [
  `CREATE TABLE IF NOT EXISTS tasks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    title TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'todo',
    due TEXT,
    done_when TEXT,
    notes TEXT,
    priority TEXT,
    tags TEXT NOT NULL DEFAULT '[]',
    rank REAL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    done_at TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS task_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    task_id INTEGER NOT NULL,
    kind TEXT NOT NULL,
    text TEXT,
    at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS task_events_task ON task_events(task_id, id)`,
];

interface LocalRow {
  id: number;
  title: string;
  status: HubStatus;
  due: string | null;
  done_when: string | null;
  notes: string | null;
  priority: "high" | "medium" | "low" | null;
  tags: string;
  rank: number | null;
  created_at: string;
  updated_at: string;
  done_at: string | null;
  comment_count?: number;
}

const ME = { email: "me", name: "You" };

export class LocalSource implements BacklogSource {
  readonly kind = "local" as const;
  constructor(private readonly db: Database.Database) {}

  private toTask(r: LocalRow): SourceTask {
    let tags: string[] = [];
    try {
      const parsed: unknown = JSON.parse(r.tags);
      if (Array.isArray(parsed)) tags = parsed.filter((t): t is string => typeof t === "string");
    } catch {
      // keep no tags
    }
    return {
      id: r.id,
      title: r.title,
      owner_email: ME.email,
      status: r.status,
      due: r.due,
      done_when: r.done_when,
      notes: r.notes,
      links: [],
      tags,
      rank: r.rank,
      created_at: r.created_at,
      updated_at: r.updated_at,
      done_at: r.done_at,
      origin: null,
      origin_date: null,
      priority: r.priority,
      comment_count: r.comment_count ?? 0,
    };
  }

  private event(taskId: number, kind: string, text: string | null) {
    this.db
      .prepare(`INSERT INTO task_events (task_id, kind, text, at) VALUES (?, ?, ?, ?)`)
      .run(taskId, kind, text, new Date().toISOString());
  }

  private row(id: number): LocalRow {
    const row = this.db
      .prepare(
        `SELECT t.*, (SELECT COUNT(*) FROM task_events e WHERE e.task_id = t.id AND e.kind = 'comment') AS comment_count
         FROM tasks t WHERE t.id = ?`,
      )
      .get(id) as LocalRow | undefined;
    if (row === undefined) throw new SourceError(`Task #${id} not found`, 404);
    return row;
  }

  async meta(): Promise<SourceMeta> {
    const rows = this.db.prepare(`SELECT tags FROM tasks`).all() as { tags: string }[];
    const names = new Set<string>();
    for (const r of rows) {
      try {
        for (const t of JSON.parse(r.tags) as unknown[]) if (typeof t === "string") names.add(t);
      } catch {
        // skip a bad row
      }
    }
    return { me: ME, people: [ME], tags: [...names].sort().map((t) => ({ id: t, name: t, color: null })) };
  }

  async tasks(): Promise<SourceTask[]> {
    const weekAgo = new Date(Date.now() - 7 * 86_400_000).toISOString();
    const rows = this.db
      .prepare(
        `SELECT t.*, (SELECT COUNT(*) FROM task_events e WHERE e.task_id = t.id AND e.kind = 'comment') AS comment_count
         FROM tasks t WHERE t.status != 'done' OR t.done_at >= ?`,
      )
      .all(weekAgo) as LocalRow[];
    return rows.map((r) => this.toTask(r));
  }

  async task(id: number): Promise<{ task: SourceTask; events: SourceEvent[] }> {
    const task = this.toTask(this.row(id));
    const events = (
      this.db.prepare(`SELECT * FROM task_events WHERE task_id = ? ORDER BY id`).all(id) as {
        id: number;
        kind: string;
        text: string | null;
        at: string;
      }[]
    ).map((e) => ({ id: e.id, kind: e.kind, actor_email: null, via: "local", text: e.text, at: e.at }));
    return { task, events };
  }

  async create(fields: TaskFields & { title: string }): Promise<SourceTask> {
    const now = new Date().toISOString();
    const status = fields.status ?? "todo";
    const info = this.db
      .prepare(
        `INSERT INTO tasks (title, status, due, done_when, notes, priority, tags, created_at, updated_at, done_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        fields.title.trim(),
        status,
        fields.due ?? null,
        fields.done_when ?? null,
        fields.notes ?? null,
        fields.priority ?? null,
        JSON.stringify(fields.tags ?? []),
        now,
        now,
        status === "done" ? now : null,
      );
    const id = Number(info.lastInsertRowid);
    this.event(id, "created", null);
    return this.toTask(this.row(id));
  }

  async patch(id: number, fields: TaskFields): Promise<SourceTask> {
    const before = this.row(id);
    const sets: string[] = ["updated_at = ?"];
    const values: unknown[] = [new Date().toISOString()];
    const put = (column: string, value: unknown) => {
      sets.push(`${column} = ?`);
      values.push(value);
    };
    if (fields.title !== undefined) put("title", fields.title.trim());
    if (fields.due !== undefined) put("due", fields.due);
    if (fields.done_when !== undefined) put("done_when", fields.done_when);
    if (fields.notes !== undefined) put("notes", fields.notes);
    if (fields.priority !== undefined) put("priority", fields.priority);
    if (fields.tags !== undefined) put("tags", JSON.stringify(fields.tags));
    if (fields.status !== undefined && fields.status !== before.status) {
      put("status", fields.status);
      put("done_at", fields.status === "done" ? new Date().toISOString() : null);
      this.event(id, "status", `${before.status} → ${fields.status}`);
    }
    this.db.prepare(`UPDATE tasks SET ${sets.join(", ")} WHERE id = ?`).run(...values, id);
    return this.toTask(this.row(id));
  }

  async remove(id: number): Promise<void> {
    this.db.prepare(`DELETE FROM task_events WHERE task_id = ?`).run(id);
    this.db.prepare(`DELETE FROM tasks WHERE id = ?`).run(id);
  }

  async comment(id: number, text: string): Promise<void> {
    this.row(id);
    this.event(id, "comment", text);
  }
}
