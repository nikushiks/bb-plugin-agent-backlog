// Agent Backlog: a backlog board in bb where agents take tasks.
//
// Tasks live in the plugin's own database, or in any Backlog API set in the
// settings. The plugin adds the agent layer, shaped after Entire VC Mesh's turn
// commands: an agent works on a task in its own bb thread and ends each turn
// with one of note, ask (the user), ask_agent, wait, hand_off or done (straight
// to done, or to the user's check). Anything that needs the user lands in
// «Needs you» until they answer.
import {
  PluginCliError,
  cliCommand,
  defineCli,
  experimental_PluginRpcRefusal,
  type BbPluginApi,
} from "@get-bb/plugin-sdk";
import { z } from "zod";
import { rpcContract, type Board, type Evidence, type ModelChoice, type Run, type Task, type Wait } from "./contract";
import {
  ACTIVE_RUN_STATES,
  DEFAULT_RULES,
  compareInLane,
  laneOf,
  modelLabel,
  parseRules,
  pickModel,
  priorityOrder,
  safeHttpUrl,
  todayIso,
  type ModelRule,
} from "./lib/logic";
import { TOOL_RULES, buildPrompt, oneLine } from "./lib/prompt";
import { RUN_MIGRATIONS, RunStore } from "./lib/runs";
import {
  HttpSource,
  LOCAL_MIGRATIONS,
  LocalSource,
  SourceError,
  resolveHttpConfig,
  type BacklogSource,
  type SourceMeta,
  type SourceTask,
} from "./lib/source";

export { rpcContract };

const CACHE_MS = 15_000;
const SECTION_NAME = "Backlog";

/** Short names an agent can use for another agent's model. */
const AGENT_ALIASES: Record<string, { providerId: string; model: string; reasoningLevel: string }> = {
  opus: { providerId: "claude-code", model: "claude-opus-5-5", reasoningLevel: "high" },
  sonnet: { providerId: "claude-code", model: "claude-sonnet-5-5", reasoningLevel: "high" },
  haiku: { providerId: "claude-code", model: "claude-haiku-5-5", reasoningLevel: "medium" },
  sol: { providerId: "codex", model: "gpt-6.2-sol", reasoningLevel: "high" },
};

type Refusal = "conflict" | "not_found" | "invalid" | "forbidden";
function refuse(code: Refusal, message: string): never {
  throw new experimental_PluginRpcRefusal({ code, message });
}

function agentError(message: string, code: string, hint?: string): never {
  throw new PluginCliError(message, hint === undefined ? { code } : { code, hint });
}

function parseWhen(raw: string, field: string): number {
  const ms = Date.parse(raw);
  if (!Number.isFinite(ms)) {
    agentError(`${field}: not a date and time: ${raw}`, "bad_time", "Use ISO 8601 with an offset, e.g. 2026-11-28T10:00:00+04:00.");
  }
  return ms;
}

function fmtWhen(ms: number): string {
  return new Date(ms).toLocaleString("en-US", { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false });
}

type PermissionMode = "full" | "auto" | "accept-edits";

function safeTaskUrl(raw: string): string | null {
  return safeHttpUrl(raw.replace(/\{id\}/g, "1")) !== null ? raw.trim() : null;
}

export default async function plugin(bb: BbPluginApi) {
  const settings = bb.settings.define({
    source: {
      type: "select",
      label: "Where tasks live",
      options: ["local", "http"],
      experimental_optionLabels: { local: "In this plugin", http: "A Backlog API" },
      default: "local",
    },
    apiUrl: { type: "string", label: "Backlog API: base URL", default: "" },
    apiPath: { type: "string", label: "Backlog API: path after the base URL", default: "" },
    apiKey: { type: "string", label: "Backlog API: bearer key", secret: true },
    envFile: { type: "string", label: "Backlog API: or read the URL and key from this dotenv file", default: "" },
    envUrlVar: { type: "string", label: "Dotenv variable with the URL", default: "BACKLOG_API_URL" },
    envKeyVar: { type: "string", label: "Dotenv variable with the key", default: "BACKLOG_API_KEY" },
    taskUrl: { type: "string", label: "Link to a task in the source, with {id} (optional)", default: "" },
    project: { type: "project", label: "Project for agent threads" },
    permissionMode: {
      type: "select",
      label: "Agent permissions",
      options: ["full", "auto", "accept-edits"],
      experimental_optionLabels: { full: "Full", auto: "Auto", "accept-edits": "File edits only" },
      default: "full",
    },
    agentLanguage: { type: "string", label: "Language agents write to you in", default: "English" },
    autopilot: { type: "boolean", label: "Autopilot", default: false },
    maxAgents: {
      type: "number",
      label: "Autopilot: agents at once",
      experimental_schema: z.number().int().min(1).max(6),
      default: 2,
    },
    dailyLimit: {
      type: "number",
      label: "Autopilot: starts a day",
      experimental_schema: z.number().int().min(1).max(50),
      default: 8,
    },
    autopilotTags: { type: "string", label: "Autopilot: only these tags (comma list, empty = all)", default: "" },
    modelRules: {
      type: "string",
      label: "Model rules (JSON, first match wins; also edited on the board)",
      experimental_multiline: true,
      experimental_schema: z.string().refine((v) => {
        try {
          return Array.isArray(JSON.parse(v));
        } catch {
          return false;
        }
      }, "Must be a JSON array of rules"),
      default: JSON.stringify(DEFAULT_RULES, null, 2),
    },
  });

  const db = bb.storage.database();
  bb.storage.migrate(db, [...RUN_MIGRATIONS, ...LOCAL_MIGRATIONS]);
  const runs = new RunStore(db);
  const local = new LocalSource(db);

  // ---- The backlog source ------------------------------------------------------

  let http: HttpSource | null = null;
  let current: BacklogSource = local;
  let sourceGen = 0;
  let lastSourceSig = "";

  // ---- Cache --------------------------------------------------------------------

  let meta: { at: number; value: SourceMeta } | null = null;
  let cache: { at: number; tasks: SourceTask[] } | null = null;
  let lastError: string | null = null;
  let inflight: { gen: number; promise: Promise<SourceTask[]> } | null = null;

  async function applySource() {
    const s = await settings.get();
    const sig = JSON.stringify([
      s.source,
      s.apiUrl,
      s.apiPath,
      typeof s.apiKey === "string" ? s.apiKey.length : 0,
      s.envFile,
      s.envUrlVar,
      s.envKeyVar,
    ]);
    if (s.source === "http") {
      http ??= new HttpSource(async () => {
        const v = await settings.get();
        return resolveHttpConfig({
          apiUrl: v.apiUrl,
          apiPath: v.apiPath,
          apiKey: typeof v.apiKey === "string" ? v.apiKey : undefined,
          envFile: v.envFile,
          envUrlVar: v.envUrlVar,
          envKeyVar: v.envKeyVar,
        });
      });
      current = http;
    } else {
      current = local;
    }
    if (runs.scope !== current.kind || sig !== lastSourceSig) {
      runs.scope = current.kind;
      lastSourceSig = sig;
      sourceGen += 1;
      cache = null;
      meta = null;
      inflight = null;
      lastError = null;
    }
  }

  await applySource();
  settings.onChange(() => {
    void applySource().then(() => changed());
  });

  async function getMeta(): Promise<SourceMeta> {
    if (meta !== null && Date.now() - meta.at < 10 * 60_000) return meta.value;
    const gen = sourceGen;
    const kind = current.kind;
    try {
      const value = await current.meta();
      if (gen === sourceGen) {
        meta = { at: Date.now(), value };
        await bb.storage.kv.set(`meta:${kind}`, value).catch(() => undefined);
      }
      return value;
    } catch (error) {
      // Who «me» is survives reloads, so a failed read still shows the user's own tasks.
      const saved = await bb.storage.kv.get<SourceMeta>(`meta:${kind}`).catch(() => null);
      if (saved) return saved;
      throw error;
    }
  }

  async function getTasks(force = false): Promise<SourceTask[]> {
    if (!force && cache !== null && Date.now() - cache.at < CACHE_MS) return cache.tasks;
    const gen = sourceGen;
    if (inflight === null || inflight.gen !== gen) {
      const promise = current
        .tasks()
        .then((tasks) => {
          if (gen === sourceGen) {
            cache = { at: Date.now(), tasks };
            lastError = null;
          }
          return tasks;
        })
        .finally(() => {
          if (inflight?.gen === gen) inflight = null;
        });
      inflight = { gen, promise };
    }
    return inflight.promise;
  }

  function patchCache(id: number, fields: Partial<SourceTask>) {
    if (cache === null) return;
    cache = {
      at: cache.at,
      tasks: cache.tasks.map((t) => (t.id === id ? { ...t, ...fields, updated_at: new Date().toISOString() } : t)),
    };
  }

  function changed(taskId?: number) {
    bb.rpc.experimental_invalidate(taskId === undefined ? ["board"] : ["board", `task:${taskId}`]);
  }

  async function rules(): Promise<ModelRule[]> {
    return parseRules((await settings.get()).modelRules);
  }

  function warn(what: string, detail: unknown) {
    bb.log.warn(`${what}: ${detail instanceof Error ? detail.message : String(detail)}`);
  }

  /** Writes from agent actions never block the agent: failures are logged. */
  async function sourceWrite(what: string, fn: () => Promise<unknown>) {
    try {
      await fn();
    } catch (error) {
      warn(`backlog ${what} failed`, error);
    }
  }

  async function setStatus(id: number, status: SourceTask["status"]) {
    await sourceWrite("status", () => current.patch(id, { status }));
    patchCache(id, { status, ...(status === "done" ? { done_at: new Date().toISOString() } : {}) });
  }

  async function note(id: number, text: string) {
    await sourceWrite("comment", () => current.comment(id, text));
  }

  // ---- Views ------------------------------------------------------------------

  function toTask(h: SourceTask, run: Run | null, m: SourceMeta | null, ruleList: ModelRule[], today: string): Task {
    const owner = h.owner_email ?? null;
    const base = {
      title: h.title,
      notes: h.notes ?? null,
      doneWhen: h.done_when ?? null,
      priority: h.priority ?? null,
      tags: h.tags ?? [],
    };
    return {
      id: h.id,
      title: h.title,
      status: h.status,
      lane: laneOf(h.status, run),
      ownerEmail: owner,
      ownerName: m?.people.find((p) => p.email === owner)?.name ?? owner,
      mine: owner === null || owner === m?.me.email,
      due: h.due ?? null,
      overdue: h.status !== "done" && h.due !== null && h.due < today,
      priority: base.priority,
      tags: base.tags,
      origin: h.origin ?? null,
      originDate: h.origin_date ?? null,
      doneWhen: base.doneWhen,
      notes: base.notes,
      links: (h.links ?? [])
        .map((l) => {
          const safe = safeHttpUrl(l?.url);
          return safe === null ? null : { url: safe, label: l.label ?? null };
        })
        .filter((l): l is { url: string; label: string | null } => l !== null),
      commentCount: h.comment_count ?? 0,
      rank: h.rank ?? null,
      createdAt: h.created_at,
      updatedAt: h.updated_at,
      doneAt: h.done_at ?? null,
      run,
      suggestion: pickModel(base, ruleList),
    };
  }

  function startOfToday(): number {
    const d = new Date();
    d.setHours(0, 0, 0, 0);
    return d.getTime();
  }

  async function autopilotState(tasks: SourceTask[] | null, m: SourceMeta | null) {
    const s = await settings.get();
    const candidate = tasks === null || m === null ? null : nextCandidate(tasks, m, s.autopilotTags);
    return {
      enabled: s.autopilot,
      tags: s.autopilotTags,
      maxAgents: s.maxAgents,
      dailyLimit: s.dailyLimit,
      running: runs.inStates(["running", "asking_agent"]).filter((r) => r.src === current.kind && runs.isLatest(r)).length,
      startedToday: runs.countStartedSince(startOfToday(), "autopilot"),
      nextCandidate: candidate === null ? null : { id: candidate.id, title: candidate.title },
    };
  }

  function nextCandidate(tasks: SourceTask[], m: SourceMeta, tagFilter: string): SourceTask | null {
    const wanted = tagFilter
      .split(",")
      .map((t) => t.trim().toLowerCase())
      .filter(Boolean);
    const latest = runs.latestByTask();
    const dayAgo = Date.now() - 24 * 3600_000;
    const pool = tasks.filter((t) => {
      if (t.status !== "todo" || (t.owner_email !== null && t.owner_email !== m.me.email)) return false;
      if (!t.done_when?.trim()) return false;
      if (wanted.length > 0 && !(t.tags ?? []).some((tag) => wanted.includes(tag.toLowerCase()))) return false;
      const run = latest.get(t.id);
      if (run && (ACTIVE_RUN_STATES.has(run.state) || run.startedAt > dayAgo)) return false;
      return true;
    });
    pool.sort(
      (a, b) =>
        priorityOrder(a.priority ?? null) - priorityOrder(b.priority ?? null) ||
        (a.due ?? "9999").localeCompare(b.due ?? "9999") ||
        (a.rank ?? 1e9) - (b.rank ?? 1e9),
    );
    return pool[0] ?? null;
  }

  function describeRule(r: ModelRule): string {
    const parts: string[] = [];
    if (r.when.priority?.length) parts.push(`priority ${r.when.priority.join(", ")}`);
    if (r.when.tags?.length) parts.push(`tags ${r.when.tags.join(", ")}`);
    if (r.when.keywords?.length) parts.push(`words ${r.when.keywords.slice(0, 6).join(", ")}${r.when.keywords.length > 6 ? "…" : ""}`);
    return parts.length > 0 ? `If ${parts.join(" or ")}` : "Everything else";
  }

  async function setupState() {
    const s = await settings.get();
    const projectId = typeof s.project === "string" && s.project !== "" ? s.project : null;
    const projects = await bb.sdk.projects
      .list({ includePersonal: true })
      .then((list) => list.map((p) => ({ id: p.id, name: p.name })))
      .catch(() => [] as { id: string; name: string }[]);
    let projectName = projectId === null ? null : (projects.find((p) => p.id === projectId)?.name ?? null);
    if (projectId !== null && projectName === null) {
      projectName = await bb.sdk.projects
        .get({ projectId })
        .then((p) => p.name)
        .catch(() => null);
    }
    return {
      projectId,
      projectName,
      projects,
      permissionMode: s.permissionMode as PermissionMode,
      agentLanguage: s.agentLanguage.trim() || "English",
    };
  }

  async function buildBoard(scope: "mine" | "all"): Promise<Board> {
    // Each read falls back to its last good copy, so a source hiccup never empties the board.
    const [m, tasks] = await Promise.all([
      getMeta().catch((error: unknown) => {
        warn("backlog meta read failed", error);
        return meta?.value ?? null;
      }),
      getTasks().catch((error: unknown) => {
        lastError = error instanceof Error ? error.message : String(error);
        warn("backlog read failed", error);
        return cache?.tasks ?? null;
      }),
    ]);
    const s = await settings.get();
    const ruleList = await rules();
    const latest = runs.latestByTask();
    const today = todayIso();
    const views = (tasks ?? [])
      .map((h) => toTask(h, latest.get(h.id) ?? null, m, ruleList, today))
      .filter((t) => scope === "all" || t.mine || (t.run !== null && t.lane !== "done"));
    views.sort((a, b) => (a.lane === b.lane ? compareInLane(a.lane, a, b) : 0));
    return {
      me: m === null ? null : { email: m.me.email, name: m.me.name },
      tasks: views,
      tags: (m?.tags ?? []).map((t) => ({ id: t.id, name: t.name, color: t.color ?? null })),
      autopilot: await autopilotState(tasks, m),
      rules: ruleList.map((r) => ({
        key: r.key,
        label: r.label,
        providerId: r.providerId,
        model: r.model,
        reasoningLevel: r.reasoningLevel,
        modelLabel: modelLabel(r.model),
        why: describeRule(r),
      })),
      ruleSpecs: ruleList.map((r) => ({
        key: r.key,
        label: r.label,
        providerId: r.providerId,
        model: r.model,
        reasoningLevel: r.reasoningLevel,
        when: {
          priority: (r.when.priority ?? []).filter((p): p is "high" | "medium" | "low" => ["high", "medium", "low"].includes(p)),
          tags: r.when.tags ?? [],
          keywords: r.when.keywords ?? [],
        },
      })),
      source: { kind: current.kind, taskUrl: current.kind === "http" ? safeTaskUrl(s.taskUrl) : null },
      setup: await setupState(),
      fetchedAt: cache?.at ?? Date.now(),
      error: lastError,
    };
  }

  // ---- Threads ----------------------------------------------------------------

  let sectionId: string | null = null;
  async function backlogSection(): Promise<string | null> {
    if (sectionId !== null) return sectionId;
    try {
      const list = await bb.sdk.threadSections.list();
      const found = list.find((s) => s.name === SECTION_NAME);
      sectionId = found?.id ?? (await bb.sdk.threadSections.create({ name: SECTION_NAME })).id;
    } catch (error) {
      warn("thread section unavailable", error);
    }
    return sectionId;
  }

  async function projectId(): Promise<string> {
    const configured = (await settings.get()).project;
    if (typeof configured === "string" && configured !== "") return configured;
    refuse("invalid", "Pick the project for agent threads in the Rules tab first");
  }

  async function permissionMode(): Promise<PermissionMode> {
    return (await settings.get()).permissionMode as PermissionMode;
  }

  async function sendToThread(threadId: string, text: string) {
    await bb.sdk.threads.send({ threadId, input: [{ type: "text", text, mentions: [] }], mode: "auto" });
  }

  // ---- Agent lifecycle ----------------------------------------------------------

  const starting = new Set<number>();

  async function startAgent(input: {
    id: number;
    providerId?: string;
    model?: string;
    reasoningLevel?: string | null;
    extra?: string;
    source: "manual" | "autopilot";
    why?: string;
  }): Promise<{ threadId: string }> {
    const existing = runs.latestForTask(input.id);
    if (existing !== null && ACTIVE_RUN_STATES.has(existing.state)) refuse("conflict", "An agent is already on this task");
    if (starting.has(input.id)) refuse("conflict", "The agent is already starting");
    starting.add(input.id);
    let runId: number | null = null;
    try {
      const project = await projectId();
      const [m, detail] = await Promise.all([getMeta().catch(() => null), current.task(input.id)]);
      const task = detail.task;
      if (task.status === "done") refuse("conflict", "The task is already closed");
      const suggestion = pickModel(
        { title: task.title, notes: task.notes, doneWhen: task.done_when, priority: task.priority, tags: task.tags ?? [] },
        await rules(),
      );
      const choice: ModelChoice =
        input.providerId !== undefined && input.model !== undefined
          ? {
              ...suggestion,
              providerId: input.providerId,
              model: input.model,
              reasoningLevel: input.reasoningLevel ?? null,
              modelLabel: modelLabel(input.model),
              why: input.why ?? (input.model !== suggestion.model ? "picked by hand" : suggestion.why),
            }
          : suggestion;
      const run = runs.create({
        taskId: task.id,
        providerId: choice.providerId,
        model: choice.model,
        reasoningLevel: choice.reasoningLevel,
        modelLabel: choice.modelLabel,
        why: choice.why,
        source: input.source,
      });
      runId = run.id;
      const ownerName = m?.people.find((p) => p.email === task.owner_email)?.name ?? task.owner_email;
      const title = oneLine(`#${task.id} ${task.title}`, 90);
      const s = await settings.get();
      const thread = await bb.sdk.threads.spawn({
        projectId: project,
        environment: { type: "project-default" },
        prompt: buildPrompt(task, detail.events, ownerName, input.extra ?? null, s.agentLanguage.trim() || "English"),
        title,
        providerId: choice.providerId,
        model: choice.model,
        ...(choice.reasoningLevel ? { reasoningLevel: choice.reasoningLevel } : {}),
        permissionMode: await permissionMode(),
        sectionId: await backlogSection(),
        pluginMetadata: { taskId: task.id, runId: run.id },
      });
      runs.update(run.id, { threadId: thread.id });
      await setStatus(task.id, "doing");
      await note(
        task.id,
        `Agent took the task${input.source === "autopilot" ? " (autopilot)" : ""}: ${choice.modelLabel}, ${choice.why}. bb thread «${title}».`,
      );
      changed(task.id);
      return { threadId: thread.id };
    } catch (error) {
      if (runId !== null && runs.get(runId)?.threadId === null) runs.remove(runId);
      throw error;
    } finally {
      starting.delete(input.id);
    }
  }

  /** Resume a run's own thread with a message and put the card back in progress. */
  async function resume(run: Run, message: string, comment: string | null) {
    if (run.threadId === null) refuse("not_found", "This task has no agent thread");
    await sendToThread(run.threadId, message);
    runs.update(run.id, {
      state: "running",
      question: null,
      interaction: false,
      askDeadline: null,
      askDefault: null,
      wait: null,
      seen: true,
    });
    if (run.src === current.kind) {
      await setStatus(run.taskId, "doing");
      if (comment !== null) await note(run.taskId, comment);
    }
    changed(run.taskId);
  }

  function runForThread(threadId: string | null): Run {
    if (threadId === null) {
      agentError("This works only inside an agent's task thread", "no_thread", "Pass --task <number> outside a task thread.");
    }
    const run = runs.byThread(threadId);
    if (run === null) agentError("This thread is not tied to a backlog task", "no_task");
    if (!runs.isLatest(run)) agentError("This task has moved to another agent's thread", "not_current");
    if (run.src !== current.kind) agentError("The board now reads another backlog source", "source_changed");
    return run;
  }

  function aliasFor(agent: string) {
    const alias = AGENT_ALIASES[agent.toLowerCase()];
    if (alias === undefined) {
      agentError(`Unknown agent: ${agent}`, "bad_agent", `Use one of: ${Object.keys(AGENT_ALIASES).join(", ")}.`);
    }
    return alias;
  }

  async function agentNote(run: Run, text: string): Promise<string> {
    runs.update(run.id, { note: oneLine(text, 160) });
    changed(run.taskId);
    return "Noted on the card. Keep working.";
  }

  async function agentAsk(
    run: Run,
    input: { question: string; done: string | null; options: string[]; deadline: string | null; default: string | null },
  ): Promise<string> {
    const deadline = input.deadline ? parseWhen(input.deadline, "deadline") : null;
    if (deadline !== null && !input.default?.trim()) {
      agentError("A deadline needs a default answer", "no_default", "Pass the answer to use if the user does not reply in time.");
    }
    runs.update(run.id, {
      state: "needs_you",
      question: input.question.trim(),
      questionDone: input.done?.trim() || null,
      options: input.options.map((o) => oneLine(o, 120)).slice(0, 4),
      interaction: false,
      askDeadline: deadline,
      askDefault: input.default?.trim() || null,
      seen: false,
    });
    await setStatus(run.taskId, "waiting");
    await note(
      run.taskId,
      `Agent question: ${input.question.trim()}${input.done ? `\nAlready done: ${input.done.trim()}` : ""}${
        deadline !== null ? `\nIf there is no answer by ${fmtWhen(deadline)}: ${input.default}` : ""
      }`,
    );
    changed(run.taskId);
    return "Your question is on the card in «Needs you». End your turn now: the user's answer will arrive as a message in this thread.";
  }

  async function agentAskAgent(run: Run, input: { question: string; agent: string; context: string | null }): Promise<string> {
    const alias = aliasFor(input.agent);
    const task = (cache?.tasks ?? []).find((t) => t.id === run.taskId);
    const helper = await bb.sdk.threads.spawn({
      projectId: await projectId(),
      environment: { type: "project-default" },
      prompt: [
        `An agent working on backlog task #${run.taskId}${task ? ` «${task.title}»` : ""} asks for your help.`,
        "",
        `Question: ${input.question.trim()}`,
        input.context?.trim() ? `\nContext from it:\n${input.context.trim()}` : "",
        "",
        "Answer in one message: the whole message goes back to it. Do not message people and do not spend money.",
      ].join("\n"),
      title: oneLine(`#${run.taskId} help: ${input.question}`, 90),
      providerId: alias.providerId,
      model: alias.model,
      reasoningLevel: alias.reasoningLevel,
      permissionMode: await permissionMode(),
      sectionId: await backlogSection(),
      ...(run.threadId ? { parentThreadId: run.threadId } : {}),
      pluginMetadata: { helperForRun: run.id, taskId: run.taskId, helper: true },
    });
    runs.update(run.id, {
      state: "asking_agent",
      helperThreadId: helper.id,
      helperLabel: modelLabel(alias.model),
      question: input.question.trim(),
      note: `Asked ${modelLabel(alias.model)}: ${oneLine(input.question, 120)}`,
    });
    changed(run.taskId);
    return `Asked ${modelLabel(alias.model)} in its own thread. End your turn now: its answer will arrive as a message in this thread.`;
  }

  async function agentWait(
    run: Run,
    input: { on: "task" | "time" | "event"; task: number | null; until: string | null; event: string | null; why: string },
  ): Promise<string> {
    let wait: Wait;
    if (input.on === "task") {
      if (input.task === null || !Number.isInteger(input.task) || input.task <= 0) {
        agentError("A task wait needs a positive task number", "no_task_id");
      }
      if (input.task === run.taskId) agentError("A task cannot wait for itself", "self_wait");
      const blocker = await current.task(input.task).catch(() => null);
      if (blocker === null) agentError(`Task #${input.task} not found in the backlog`, "task_not_found");
      if (blocker.task.status === "done") agentError(`Task #${input.task} is already done; go on`, "already_done");
      wait = { on: "task", taskId: input.task, taskTitle: blocker.task.title, until: null, event: null, why: input.why };
    } else if (input.on === "time") {
      if (input.until === null) agentError("A time wait needs until", "no_until");
      const until = parseWhen(input.until, "until");
      if (until <= Date.now()) agentError("That time has already passed; go on", "past_time");
      wait = { on: "time", taskId: null, taskTitle: null, until, event: null, why: input.why };
    } else {
      if (!input.event?.trim()) agentError("An event wait needs the event: who does what", "no_event");
      const until = input.until ? parseWhen(input.until, "until") : null;
      wait = { on: "event", taskId: null, taskTitle: null, until, event: input.event.trim(), why: input.why };
    }
    runs.update(run.id, { state: "waiting", wait, note: oneLine(input.why, 160) });
    await setStatus(run.taskId, "waiting");
    const what =
      wait.on === "task"
        ? `task #${wait.taskId} «${wait.taskTitle}»`
        : wait.on === "time"
          ? `until ${fmtWhen(wait.until!)}`
          : `for: ${wait.event}${wait.until ? ` (check by ${fmtWhen(wait.until)})` : ""}`;
    await note(run.taskId, `Agent waits ${what}. ${input.why}`);
    changed(run.taskId);
    return "Waiting. End your turn now: this thread gets a message when the wait is over.";
  }

  async function agentHandOff(run: Run, input: { agent: string; why: string; summary: string }): Promise<string> {
    const alias = aliasFor(input.agent);
    runs.update(run.id, { state: "handed_off", finishedAt: Date.now(), note: oneLine(input.why, 160) });
    try {
      await startAgent({
        id: run.taskId,
        ...alias,
        source: run.source,
        why: `from ${run.modelLabel}: ${oneLine(input.why, 80)}`,
        extra: [
          `Another agent (${run.modelLabel}) handed this task to you. Why: ${input.why}`,
          `What it has done: ${input.summary}`,
          run.threadId ? `Its bb thread: ${run.threadId} (bb thread output ${run.threadId}).` : "",
        ]
          .filter(Boolean)
          .join("\n"),
      });
    } catch (error) {
      runs.update(run.id, { state: "running", finishedAt: null });
      throw error;
    }
    await note(run.taskId, `${run.modelLabel} handed the task to ${modelLabel(alias.model)}: ${input.why}`);
    return `Handed off to ${modelLabel(alias.model)}. Stop here: your part is over.`;
  }

  async function agentDone(run: Run, summary: string, evidence: Evidence[], check: boolean): Promise<string> {
    const clean = evidence
      .map((e) => {
        const label = e.label.trim();
        const url = safeHttpUrl(e.url);
        const path = e.path?.trim() || (url === null && e.url?.trim() ? e.url.trim() : null);
        return label && (url || path) ? { label, url, path } : null;
      })
      .filter((e): e is Evidence => e !== null);
    if (clean.length === 0) agentError("Without evidence the task does not close", "no_evidence", "Add a file path, a URL or a record id.");
    runs.update(run.id, {
      state: check ? "check" : "done",
      summary: summary.trim(),
      evidence: clean,
      question: null,
      wait: null,
      finishedAt: Date.now(),
      seen: false,
    });
    const proof = clean.map((e) => `- ${e.label}: ${e.url ?? e.path}`).join("\n");
    if (check) {
      await setStatus(run.taskId, "waiting");
      await note(run.taskId, `Ready to check (${run.modelLabel}): ${summary.trim()}\nEvidence:\n${proof}`);
    } else {
      await note(run.taskId, `Done (${run.modelLabel}): ${summary.trim()}\nEvidence:\n${proof}`);
      await setStatus(run.taskId, "done");
    }
    changed(run.taskId);
    return check
      ? "The result is on the card for the user to check. End your turn: if they send it back, their note arrives in this thread."
      : "The task is closed. Summary and evidence are on the card.";
  }

  // ---- Wake-ups: task and time waits, ask deadlines ---------------------------------

  async function wakeDue(tasks: SourceTask[]) {
    const now = Date.now();
    for (const run of runs.inStates(["waiting", "needs_you"])) {
      if (run.src !== current.kind || !runs.isLatest(run) || run.threadId === null) continue;
      try {
        if (run.state === "needs_you" && run.askDeadline !== null && run.askDeadline <= now && run.askDefault) {
          await resume(
            run,
            `The user did not answer by ${fmtWhen(run.askDeadline)}. Go with the default: ${run.askDefault}`,
            `No answer by the deadline; the agent went on with the default: ${run.askDefault}`,
          );
        } else if (run.state === "waiting" && run.wait !== null) {
          const w = run.wait;
          if (w.on === "task" && w.taskId !== null) {
            const cached = tasks.find((t) => t.id === w.taskId);
            const done =
              cached !== undefined ? cached.status === "done" : (await current.task(w.taskId).catch(() => null))?.task.status === "done";
            if (done) {
              await resume(run, `Task #${w.taskId} «${w.taskTitle}» is done. Go on with your task.`, `Task #${w.taskId} is done; the agent went on.`);
            }
          } else if (w.on === "time" && w.until !== null && w.until <= now) {
            await resume(run, `The wait (${fmtWhen(w.until)}) is over. Go on: ${w.why}`, "The wait is over; the agent went on.");
          } else if (w.on === "event" && w.until !== null && w.until <= now) {
            await resume(
              run,
              `Time to check whether this happened: ${w.event}. Check it yourself; if not yet, call backlog_wait again.`,
              "Time to check the event; the agent is checking.",
            );
          }
        }
      } catch (error) {
        warn(`wake failed for #${run.taskId}`, error);
      }
    }
  }

  // ---- RPC ----------------------------------------------------------------------

  const ok = { ok: true as const };

  bb.rpc.register(rpcContract, {
    board: ({ scope }) => buildBoard(scope),

    async summary() {
      const open = cache?.tasks;
      const isOpen = (taskId: number) => open === undefined || open.some((t) => t.id === taskId && t.status !== "done");
      const waiting = runs
        .inStates(["needs_you", "check", "review", "failed"])
        .filter((r) => r.src === current.kind && runs.isLatest(r) && isOpen(r.taskId));
      const running = runs
        .inStates(["running", "asking_agent"])
        .filter((r) => r.src === current.kind && runs.isLatest(r)).length;
      return { needsMe: waiting.length, running };
    },

    async task({ id }) {
      const [m, detail, s] = await Promise.all([getMeta().catch(() => null), current.task(id), settings.get()]);
      patchCache(id, detail.task);
      return {
        task: toTask(detail.task, runs.latestForTask(id), m, await rules(), todayIso()),
        events: detail.events.map((e) => ({
          id: e.id,
          kind: e.kind,
          actor: m?.people.find((p) => p.email === e.actor_email)?.name ?? e.actor_email,
          via: e.via,
          text: e.text,
          at: e.at,
        })),
        runs: runs.forTask(id),
        source: { kind: current.kind, taskUrl: current.kind === "http" ? safeTaskUrl(s.taskUrl) : null },
      };
    },

    start: (input) => startAgent({ ...input, source: "manual" }),

    async answer({ id, text }) {
      const run = runs.latestForTask(id);
      if (run === null) refuse("not_found", "This task has no agent thread");
      await resume(run, `The user's answer: ${text}`, `Answer to the agent: ${text}`);
      return ok;
    },

    async accept({ id }) {
      const run = runs.latestForTask(id);
      if (run === null || run.state !== "check") refuse("conflict", "There is no result waiting for your check");
      runs.update(run.id, { state: "done", seen: true });
      await note(id, "Result accepted.");
      await setStatus(id, "done");
      changed(id);
      return ok;
    },

    async wake({ id, text }) {
      const run = runs.latestForTask(id);
      if (run === null || run.state !== "waiting") refuse("conflict", "The agent is not waiting");
      const extra = text?.trim();
      await resume(run, `The user ended the wait${extra ? `: ${extra}` : "."} Go on.`, `Wait ended by hand${extra ? `: ${extra}` : ""}.`);
      return ok;
    },

    async rework({ id, text }) {
      const run = runs.latestForTask(id);
      if (run?.threadId != null && run.state !== "stopped" && run.state !== "handed_off") {
        runs.update(run.id, { summary: null, finishedAt: null });
        await resume(run, `The user sent the task back: ${text}\nWhen you finish, call backlog_done again.`, `Sent back to the agent: ${text}`);
        return ok;
      }
      await setStatus(id, "todo");
      await startAgent({ id, extra: text, source: "manual" });
      return ok;
    },

    async stop({ id }) {
      const run = runs.latestForTask(id);
      if (run === null || !ACTIVE_RUN_STATES.has(run.state)) refuse("conflict", "No agent is working on this task");
      for (const threadId of [run.threadId, run.helperThreadId]) {
        if (threadId !== null) await bb.sdk.threads.stop({ threadId }).catch(() => undefined);
      }
      runs.update(run.id, { state: "stopped", finishedAt: Date.now(), seen: true });
      await setStatus(id, "todo");
      await note(id, "Agent stopped; the task is back in the queue.");
      changed(id);
      return ok;
    },

    async markSeen({ id }) {
      const run = runs.latestForTask(id);
      if (run !== null && !run.seen) {
        runs.update(run.id, { seen: true });
        changed(id);
      }
      return ok;
    },

    async setStatus({ id, status }) {
      await current.patch(id, { status });
      patchCache(id, { status, done_at: status === "done" ? new Date().toISOString() : null });
      const run = runs.latestForTask(id);
      if (run !== null && status === "done" && ACTIVE_RUN_STATES.has(run.state)) {
        runs.update(run.id, { state: run.state === "check" ? "done" : "stopped", finishedAt: Date.now(), seen: true });
        if (run.state !== "check") {
          for (const threadId of [run.threadId, run.helperThreadId]) {
            if (threadId !== null) await bb.sdk.threads.stop({ threadId }).catch(() => undefined);
          }
        }
      }
      changed(id);
      return ok;
    },

    async comment({ id, text }) {
      await current.comment(id, text);
      changed(id);
      return ok;
    },

    async createTask(input) {
      const task = await current.create({
        title: input.title,
        ...(input.doneWhen?.trim() ? { done_when: input.doneWhen.trim() } : {}),
        ...(input.notes?.trim() ? { notes: input.notes.trim() } : {}),
        ...(input.priority !== undefined ? { priority: input.priority } : {}),
        ...(input.due !== undefined ? { due: input.due } : {}),
        ...(input.tags?.length ? { tags: input.tags.map((t) => t.trim().toLowerCase()).filter(Boolean) } : {}),
      });
      cache = null;
      meta = null;
      changed();
      return { id: task.id };
    },

    async updateTask({ id, ...fields }) {
      const task = await current.patch(id, {
        ...(fields.title !== undefined ? { title: fields.title } : {}),
        ...(fields.doneWhen !== undefined ? { done_when: fields.doneWhen } : {}),
        ...(fields.notes !== undefined ? { notes: fields.notes } : {}),
        ...(fields.priority !== undefined ? { priority: fields.priority } : {}),
        ...(fields.due !== undefined ? { due: fields.due } : {}),
        ...(fields.tags !== undefined ? { tags: fields.tags.map((t) => t.trim().toLowerCase()).filter(Boolean) } : {}),
      });
      patchCache(id, task);
      if (fields.tags !== undefined) meta = null;
      changed(id);
      return ok;
    },

    async deleteTask({ id }) {
      const run = runs.latestForTask(id);
      if (run !== null && ACTIVE_RUN_STATES.has(run.state)) refuse("conflict", "Stop the agent before deleting the task");
      await current.remove(id);
      runs.removeForTask(id);
      cache = null;
      meta = null;
      changed();
      return ok;
    },

    async setAgentSetup({ projectId: project, permissionMode: mode, agentLanguage }) {
      if (project !== undefined) {
        await bb.sdk.projects.get({ projectId: project }).catch(() => refuse("not_found", "That project does not exist"));
      }
      await settings.experimental_set({
        ...(project !== undefined ? { project } : {}),
        ...(mode !== undefined ? { permissionMode: mode } : {}),
        ...(agentLanguage !== undefined ? { agentLanguage: agentLanguage.trim() } : {}),
      });
      changed();
      return ok;
    },

    async setRules({ rules: next }) {
      const keys = new Set<string>();
      for (const r of next) {
        if (keys.has(r.key)) refuse("invalid", `Two rules share the key ${r.key}`);
        keys.add(r.key);
      }
      const clean: ModelRule[] = next.map((r) => ({
        key: r.key,
        label: r.label.trim(),
        providerId: r.providerId,
        model: r.model,
        reasoningLevel: r.reasoningLevel,
        when: {
          ...(r.when.priority?.length ? { priority: r.when.priority } : {}),
          ...(r.when.tags?.length ? { tags: r.when.tags.map((t) => t.trim().toLowerCase()).filter(Boolean) } : {}),
          ...(r.when.keywords?.length ? { keywords: r.when.keywords.map((k) => k.trim().toLowerCase()).filter(Boolean) } : {}),
        },
      }));
      await settings.experimental_set({ modelRules: JSON.stringify(clean, null, 2) });
      changed();
      return ok;
    },

    async setAutopilot({ enabled, maxAgents, dailyLimit, tags }) {
      await settings.experimental_set({
        ...(enabled !== undefined ? { autopilot: enabled } : {}),
        ...(maxAgents !== undefined ? { maxAgents } : {}),
        ...(dailyLimit !== undefined ? { dailyLimit } : {}),
        ...(tags !== undefined ? { autopilotTags: tags.trim() } : {}),
      });
      changed();
      if (enabled) void autopilotTick();
      return ok;
    },

    async refresh() {
      if (meta !== null) meta = { ...meta, at: 0 };
      await getTasks(true).catch((error: unknown) => {
        lastError = error instanceof SourceError ? error.message : String(error);
      });
      changed();
      return ok;
    },
  });

  // ---- Agent tools (only in threads that work on a task) ----------------------------

  const evidenceInput = z.object({
    label: z.string().min(1).max(200),
    url: z.string().max(2000).optional(),
    path: z.string().max(2000).optional(),
  });
  const agentName = z.enum(["opus", "sonnet", "haiku", "sol"]);
  const toolRun = (ctx: { threadId?: string | null }) => runForThread(ctx.threadId ?? null);

  bb.agents.registerTool({
    name: "backlog_note",
    description: "Show one short line on the backlog card about what you are doing now. Does not end your turn.",
    instructions: TOOL_RULES,
    presentation: { label: { pending: "Writing the card status", completed: "Card status updated" } },
    parameters: z.object({ note: z.string().min(1).max(300) }),
    execute: async ({ note: text }, ctx) => agentNote(toolRun(ctx), text),
  });

  bb.agents.registerTool({
    name: "backlog_ask",
    description:
      "Ask the user one question on the backlog card when you cannot go on without them. Optional deadline (ISO 8601) with a default answer used if they do not reply in time. End your turn after calling it.",
    presentation: { label: { pending: "Asking the user", completed: "Question on the card" } },
    parameters: z.object({
      question: z.string().min(1).max(2000),
      done: z.string().max(2000).optional(),
      options: z.array(z.string().min(1).max(200)).max(4).optional(),
      deadline: z.string().max(40).optional(),
      default: z.string().max(500).optional(),
    }),
    execute: async (p, ctx) =>
      agentAsk(toolRun(ctx), {
        question: p.question,
        done: p.done ?? null,
        options: p.options ?? [],
        deadline: p.deadline ?? null,
        default: p.default ?? null,
      }),
  });

  bb.agents.registerTool({
    name: "backlog_ask_agent",
    description:
      "Ask another agent (opus, sonnet, haiku or sol) one question: a second opinion, a review, a piece of research. It answers in its own thread and the answer comes back here. End your turn after calling it.",
    presentation: { label: { pending: "Asking another agent", completed: "Asked another agent" } },
    parameters: z.object({ question: z.string().min(1).max(4000), agent: agentName, context: z.string().max(8000).optional() }),
    execute: async (p, ctx) => agentAskAgent(toolRun(ctx), { question: p.question, agent: p.agent, context: p.context ?? null }),
  });

  bb.agents.registerTool({
    name: "backlog_wait",
    description:
      "Wait for another backlog task to be done (on=task), for a moment (on=time, until ISO 8601), or for an outside event (on=event, optional until = when to check). The thread wakes up by itself. End your turn after calling it.",
    presentation: { label: { pending: "Setting a wait", completed: "Waiting" } },
    parameters: z.object({
      on: z.enum(["task", "time", "event"]),
      task: z.number().int().positive().optional(),
      until: z.string().max(40).optional(),
      event: z.string().max(500).optional(),
      why: z.string().min(1).max(500),
    }),
    execute: async (p, ctx) =>
      agentWait(toolRun(ctx), { on: p.on, task: p.task ?? null, until: p.until ?? null, event: p.event ?? null, why: p.why }),
  });

  bb.agents.registerTool({
    name: "backlog_hand_off",
    description:
      "Hand the whole task to another agent (opus, sonnet, haiku or sol) when it fits the rest of the work better. It starts in a new thread with your summary. Stop after calling it.",
    presentation: { label: { pending: "Handing off", completed: "Handed off" } },
    parameters: z.object({ agent: agentName, why: z.string().min(1).max(500), summary: z.string().min(1).max(4000) }),
    execute: async (p, ctx) => agentHandOff(toolRun(ctx), p),
  });

  bb.agents.registerTool({
    name: "backlog_done",
    description:
      "Finish the backlog task: a 2–4 sentence summary and at least one piece of evidence (file path, URL or record id). check=true puts the result in front of the user before the task closes; use it for anything they should look at first.",
    presentation: { label: { pending: "Finishing the task", completed: "Task finished" } },
    parameters: z.object({
      summary: z.string().min(1).max(2000),
      evidence: z.array(evidenceInput).min(1).max(10),
      check: z.boolean().optional(),
    }),
    execute: async ({ summary, evidence, check }, ctx) =>
      agentDone(
        toolRun(ctx),
        summary,
        evidence.map((e) => ({ label: e.label, url: e.url ?? null, path: e.path ?? null })),
        check ?? false,
      ),
  });

  const TOOLS = ["backlog_note", "backlog_ask", "backlog_ask_agent", "backlog_wait", "backlog_hand_off", "backlog_done"];
  bb.agents.configure((context) => {
    const isTask = typeof context.pluginMetadata.taskId === "number" && context.pluginMetadata.helper !== true;
    return { tools: isTask ? TOOLS : [], skills: ["agent-backlog"] };
  });

  // ---- CLI: the same actions, for providers without native tools ----------------------

  function cliRun(task: string | undefined, threadId: string | undefined): Run {
    if (task !== undefined) {
      const id = Number(task.replace(/^#/, ""));
      const run = Number.isInteger(id) ? runs.latestForTask(id) : null;
      if (run === null) agentError(`Task ${task} has no agent`, "no_run");
      return run;
    }
    return runForThread(threadId ?? null);
  }
  const taskOption = { type: "string" as const, description: "Task number; default: this thread's task" };
  const agentOption = {
    type: "enum" as const,
    values: ["opus", "sonnet", "haiku", "sol"],
    required: true,
    description: "Which agent",
  };

  bb.cli.register(
    defineCli({
      name: "agent-backlog",
      summary: "Agent Backlog: a task's agent reports, asks, waits, hands off and finishes",
      commands: {
        note: cliCommand({
          summary: "Show one line on the task card",
          positionals: [{ name: "text", description: "What you are doing now", required: true }],
          options: { task: taskOption },
          run: async (input, ctx) => ({
            exitCode: 0,
            stdout: await agentNote(cliRun(input.options.task, ctx.threadId), input.positionals.text),
          }),
        }),
        ask: cliCommand({
          summary: "Ask the user one question on the card, then end your turn",
          positionals: [{ name: "question", description: "The question", required: true }],
          options: {
            task: taskOption,
            done: { type: "string", description: "What is already done" },
            option: { type: "string", repeatable: true, description: "An answer option (up to 4)" },
            deadline: { type: "string", description: "ISO 8601 time to stop waiting; needs --default" },
            default: { type: "string", description: "The answer to use after the deadline" },
          },
          run: async (input, ctx) => ({
            exitCode: 0,
            stdout: await agentAsk(cliRun(input.options.task, ctx.threadId), {
              question: input.positionals.question,
              done: input.options.done ?? null,
              options: (input.options.option ?? []) as string[],
              deadline: input.options.deadline ?? null,
              default: input.options.default ?? null,
            }),
          }),
        }),
        "ask-agent": cliCommand({
          summary: "Ask another agent (opus, sonnet, haiku, sol) one question, then end your turn",
          positionals: [{ name: "question", description: "The question", required: true }],
          options: { task: taskOption, agent: agentOption, context: { type: "string", description: "Context for the other agent" } },
          run: async (input, ctx) => ({
            exitCode: 0,
            stdout: await agentAskAgent(cliRun(input.options.task, ctx.threadId), {
              question: input.positionals.question,
              agent: input.options.agent ?? "",
              context: input.options.context ?? null,
            }),
          }),
        }),
        wait: cliCommand({
          summary: 'Wait for a task (--on task --for 12), a time (--on time --until ISO) or an event (--on event --event "…")',
          positionals: [{ name: "why", description: "Why the work waits", required: true }],
          options: {
            task: taskOption,
            on: { type: "enum", values: ["task", "time", "event"], required: true, description: "What to wait for" },
            for: { type: "string", description: "The task number to wait for (--on task)" },
            until: { type: "string", description: "ISO 8601 time (--on time), or when to check (--on event)" },
            event: { type: "string", description: "Who does what (--on event)" },
          },
          run: async (input, ctx) => ({
            exitCode: 0,
            stdout: await agentWait(cliRun(input.options.task, ctx.threadId), {
              on: input.options.on as "task" | "time" | "event",
              task: input.options.for ? Number(input.options.for.replace(/^#/, "")) : null,
              until: input.options.until ?? null,
              event: input.options.event ?? null,
              why: input.positionals.why,
            }),
          }),
        }),
        "hand-off": cliCommand({
          summary: "Hand the task to another agent with your summary, then stop",
          positionals: [{ name: "summary", description: "What is done so far", required: true }],
          options: { task: taskOption, agent: agentOption, why: { type: "string", required: true, description: "Why it fits better" } },
          run: async (input, ctx) => ({
            exitCode: 0,
            stdout: await agentHandOff(cliRun(input.options.task, ctx.threadId), {
              agent: input.options.agent ?? "",
              why: input.options.why ?? "",
              summary: input.positionals.summary,
            }),
          }),
        }),
        done: cliCommand({
          summary: "Finish the task with a summary and evidence (--check: the user checks before it closes)",
          positionals: [{ name: "summary", description: "2–4 sentences", required: true }],
          options: {
            task: taskOption,
            evidence: { type: "string", repeatable: true, required: true, description: "label=url-or-path, at least one" },
            check: { type: "boolean", description: "Put the result in front of the user before closing" },
          },
          run: async (input, ctx) => {
            const evidence = ((input.options.evidence ?? []) as string[]).map((raw) => {
              const i = raw.indexOf("=");
              const label = i > 0 ? raw.slice(0, i) : raw;
              const target = i > 0 ? raw.slice(i + 1) : raw;
              const isUrl = /^https?:\/\//.test(target);
              return { label, url: isUrl ? target : null, path: isUrl ? null : target };
            });
            return {
              exitCode: 0,
              stdout: await agentDone(cliRun(input.options.task, ctx.threadId), input.positionals.summary, evidence, input.options.check ?? false),
            };
          },
        }),
        status: cliCommand({
          summary: "List tasks with an agent and their state",
          options: { json: { type: "boolean", description: "Machine-readable output" } },
          async run(input) {
            const active = runs
              .inStates(["running", "asking_agent", "waiting", "needs_you", "check", "review", "failed"])
              .filter((r) => r.src === current.kind && runs.isLatest(r));
            if (input.options.json) return { exitCode: 0, stdout: JSON.stringify(active) };
            const lines = active.map((r) => `#${r.taskId}\t${r.state}\t${r.modelLabel}\t${r.question ?? r.note ?? ""}`);
            return { exitCode: 0, stdout: lines.join("\n") || "No agents are working now." };
          },
        }),
      },
    }),
  );

  // ---- Thread events ------------------------------------------------------------------

  function activeRunFor(threadId: string): Run | null {
    const run = runs.byThread(threadId);
    return run !== null && runs.isLatest(run) ? run : null;
  }

  bb.events.on("thread.active", ({ thread }) => {
    const run = activeRunFor(thread.id);
    if (run === null) return;
    // The user wrote in the thread themselves, or answered an interaction there.
    if (run.state === "review" || run.state === "failed" || run.state === "check" || (run.state === "needs_you" && run.interaction)) {
      runs.update(run.id, { state: "running", interaction: false });
      changed(run.taskId);
    }
  });

  bb.events.on("thread.idle", ({ thread, lastAssistantText }) => {
    // A helper answered: relay its last message to the asking agent.
    const asker = runs.byHelperThread(thread.id);
    if (asker !== null && asker.state === "asking_agent" && runs.isLatest(asker)) {
      const answer = lastAssistantText ?? `(empty answer, open thread ${thread.id})`;
      void resume(asker, `${asker.helperLabel ?? "The other agent"} answered your question «${oneLine(asker.question ?? "", 200)}»:\n\n${answer}`, null).catch(
        (error: unknown) => warn("relay failed", error),
      );
      return;
    }
    const run = activeRunFor(thread.id);
    if (run === null || run.state !== "running") return;
    // The turn ended with no result, question or wait: the user should look.
    runs.update(run.id, { state: "review", note: lastAssistantText ? oneLine(lastAssistantText, 400) : run.note, seen: false });
    changed(run.taskId);
  });

  bb.events.on("thread.failed", ({ thread, error }) => {
    const run = activeRunFor(thread.id) ?? runs.byHelperThread(thread.id);
    if (run === null || !ACTIVE_RUN_STATES.has(run.state)) return;
    runs.update(run.id, {
      state: "failed",
      note: error ? oneLine(error, 300) : run.helperThreadId === thread.id ? "The helper thread failed" : "The thread failed",
      seen: false,
    });
    changed(run.taskId);
  });

  bb.events.on("interaction.pending", ({ thread }) => {
    const run = activeRunFor(thread.id);
    if (run === null || run.state === "done" || run.state === "check") return;
    runs.update(run.id, {
      state: "needs_you",
      question: "The agent waits for your decision in its thread.",
      questionDone: null,
      options: [],
      interaction: true,
      seen: false,
    });
    changed(run.taskId);
  });

  for (const event of ["thread.archived", "thread.deleted"] as const) {
    bb.events.on(event, ({ thread }) => {
      const run = activeRunFor(thread.id);
      if (run === null || !ACTIVE_RUN_STATES.has(run.state) || run.state === "check") return;
      runs.update(run.id, { state: "stopped", finishedAt: Date.now() });
      changed(run.taskId);
    });
  }

  // ---- Background: reconcile, watch the source, wake waits, autopilot ------------------------

  async function reconcile() {
    for (const run of runs.inStates(["running", "asking_agent", "needs_you", "review"])) {
      if (run.threadId === null) continue;
      try {
        const thread = await bb.sdk.threads.get({ threadId: run.threadId });
        if ("archivedAt" in thread && thread.archivedAt !== null) {
          runs.update(run.id, { state: "stopped", finishedAt: Date.now() });
        } else if (run.state === "running" && thread.status === "idle") {
          runs.update(run.id, { state: "review", seen: false });
        } else if (run.state === "running" && thread.status === "error") {
          runs.update(run.id, { state: "failed", seen: false });
        }
      } catch {
        runs.update(run.id, { state: "stopped", finishedAt: Date.now() });
      }
    }
    changed();
  }

  let autopilotBusy = false;
  async function autopilotTick() {
    if (autopilotBusy) return;
    autopilotBusy = true;
    try {
      const s = await settings.get();
      if (!s.autopilot) return;
      let running = runs.inStates(["running", "asking_agent"]).filter((r) => r.src === current.kind && runs.isLatest(r)).length;
      let today = runs.countStartedSince(startOfToday(), "autopilot");
      while (running < s.maxAgents && today < s.dailyLimit) {
        const [m, tasks] = await Promise.all([getMeta(), getTasks(true)]);
        const next = nextCandidate(tasks, m, s.autopilotTags);
        if (next === null) break;
        try {
          await startAgent({ id: next.id, source: "autopilot" });
        } catch (error) {
          warn(`autopilot start failed for #${next.id}`, error);
          break;
        }
        running += 1;
        today += 1;
      }
    } finally {
      autopilotBusy = false;
    }
  }

  bb.background.schedule("autopilot", "*/5 * * * *", autopilotTick);

  bb.background.service("watch", {
    async start(signal) {
      await reconcile().catch((error: unknown) => warn("reconcile failed", error));
      let last = "";
      while (!signal.aborted) {
        try {
          const tasks = await getTasks(true);
          const sig = tasks
            .map((t) => `${t.id}:${t.status}:${t.updated_at}`)
            .sort()
            .join("|");
          if (last !== "" && sig !== last) changed();
          last = sig;
          await wakeDue(tasks);
        } catch (error) {
          lastError = error instanceof Error ? error.message : String(error);
        }
        await new Promise<void>((resolve) => {
          const onAbort = () => {
            clearTimeout(timer);
            resolve();
          };
          const timer = setTimeout(() => {
            signal.removeEventListener("abort", onAbort);
            resolve();
          }, 60_000);
          signal.addEventListener("abort", onAbort, { once: true });
        });
      }
    },
  });

  bb.log.info("agent backlog loaded");
}
