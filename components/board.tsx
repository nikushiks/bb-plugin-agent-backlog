// The board: five lanes from the backlog plus the agent layer.
import {
  experimental_ProviderIcon as ProviderIcon,
  experimental_useAppPanel,
  experimental_useProviders,
  experimental_useRpcMutation,
  experimental_useRpcQuery,
  useBbNavigate,
  type PluginNavPanelProps,
} from "@get-bb/plugin-sdk/app";
import { useCallback, useEffect, useMemo, useState } from "react";
import type { KeyboardEvent, MouseEvent } from "react";
import { LANES, rpcContract, type Board, type Lane, type Run, type Task } from "../contract";
import { LANE_META, dueText, elapsed, formatDay } from "../lib/logic";
import { setView, taskIdFromSubPath, useView } from "../lib/view";
import { RULES_TAB } from "./rules-tab";
import { Button, Icon, Pill, Popover, PriorityGlyph, Segmented, Switch, cn, useNow } from "./ui";

export const TASK_TAB = {
  id: "task",
  context: { kind: "nav-panel", panelId: "board" },
  availability: "fixed",
} as const;

export const LANE_DOT: Record<Lane, string> = {
  queue: "bg-muted-foreground/40",
  work: "bg-primary",
  me: "bg-warning",
  others: "bg-muted-foreground/70",
  done: "bg-success",
};

export function useOpenTask() {
  const navigate = useBbNavigate();
  const panel = experimental_useAppPanel();
  return useCallback(
    (id: number) => {
      navigate.toPluginPanel("board", { subPath: String(id) });
      panel.openTab({ tab: TASK_TAB });
    },
    [navigate, panel],
  );
}

export function AgentAvatar({ providerId, className }: { providerId: string; className?: string }) {
  const { providers } = experimental_useProviders();
  const provider = providers.find((p) => p.id === providerId);
  if (provider === undefined) return <Icon name="Bot" className={className} />;
  return (
    <span
      className={cn(
        "inline-flex size-3.5 shrink-0 items-center justify-center overflow-hidden [&_img]:!size-full [&_svg]:!size-full",
        className,
      )}
    >
      <ProviderIcon providerKind="agent" provider={provider} />
    </span>
  );
}

export function LiveDot({ className }: { className?: string }) {
  return (
    <span className={cn("relative flex size-2 shrink-0", className)} aria-hidden>
      <span className="absolute inline-flex size-full animate-ping rounded-full bg-primary opacity-40" />
      <span className="relative inline-flex size-2 rounded-full bg-primary" />
    </span>
  );
}

// ---- Page -------------------------------------------------------------------

export function BoardPage({ subPath }: PluginNavPanelProps) {
  const view = useView();
  const selectedId = taskIdFromSubPath(subPath);
  const panel = experimental_useAppPanel();
  const board = experimental_useRpcQuery({
    contract: rpcContract,
    method: "board",
    input: { scope: view.scope },
  });
  const refresh = experimental_useRpcMutation({ contract: rpcContract, method: "refresh" });
  const handleRefresh = useCallback(() => {
    void refresh
      .mutate(null)
      .catch(() => undefined)
      .then(() => board.refetch());
  }, [refresh, board]);

  // A deep link or a back-navigation to a task opens its tab beside the board.
  useEffect(() => {
    if (selectedId !== null) panel.openTab({ tab: TASK_TAB });
  }, [selectedId, panel]);

  const data = board.data;
  const filtered = useMemo(() => filterTasks(data?.tasks ?? [], view.query, view.tag), [data, view.query, view.tag]);
  const byLane = useMemo(() => {
    const map = new Map<Lane, Task[]>(LANES.map((l) => [l, []]));
    for (const t of filtered) map.get(t.lane)!.push(t);
    return map;
  }, [filtered]);

  return (
    <div className="flex h-full min-h-0 flex-col bg-background">
      <Toolbar board={data} isFetching={board.isFetching || refresh.isPending} onRefresh={handleRefresh} />
      {data?.error ? (
        <div className="mx-4 mt-3 flex items-start gap-2 rounded-lg border border-destructive/40 bg-destructive/5 px-3 py-2 text-xs text-foreground">
          <Icon name="AlertTriangle" className="mt-px text-destructive" />
          <span>
            Could not reach the backlog source: {data.error}. Showing data from{" "}
            {new Date(data.fetchedAt).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" })}.
          </span>
        </div>
      ) : null}
      {board.error && data === undefined ? (
        <div className="m-4 flex items-center gap-3 rounded-lg border border-destructive/40 bg-destructive/5 p-4 text-sm">
          <span className="min-w-0 flex-1">The board did not load: {board.error.message}</span>
          <Button onClick={() => void board.refetch()}>Retry</Button>
        </div>
      ) : null}
      <div className="flex min-h-0 flex-1 gap-2 overflow-x-auto px-3 pb-3 pt-3">
        {LANES.map((lane) => (
          <Column
            key={lane}
            lane={lane}
            tasks={byLane.get(lane) ?? []}
            loading={data === undefined && board.isLoading}
            selectedId={selectedId}
            showOwner={data?.source.kind === "http" && view.scope === "all"}
          />
        ))}
      </div>
    </div>
  );
}

function filterTasks(tasks: Task[], query: string, tag: string | null): Task[] {
  const q = query.trim().toLowerCase().replace(/^#/, "");
  return tasks.filter((t) => {
    if (tag !== null && !t.tags.includes(tag)) return false;
    if (q === "") return true;
    return (
      String(t.id) === q ||
      t.title.toLowerCase().includes(q) ||
      (t.notes ?? "").toLowerCase().includes(q) ||
      (t.ownerName ?? "").toLowerCase().includes(q)
    );
  });
}

// ---- Toolbar ------------------------------------------------------------------

function Toolbar({
  board,
  isFetching,
  onRefresh,
}: {
  board: Board | undefined;
  isFetching: boolean;
  onRefresh: () => void;
}) {
  const view = useView();
  const counts = useMemo(() => {
    const tasks = board?.tasks ?? [];
    return {
      me: tasks.filter((t) => t.lane === "me").length,
      agents: tasks.filter((t) => t.run?.state === "running" || t.run?.state === "asking_agent").length,
    };
  }, [board]);
  const usedTags = useMemo(() => {
    const seen = new Set<string>();
    for (const t of board?.tasks ?? []) for (const tag of t.tags) seen.add(tag);
    return (board?.tags ?? []).filter((t) => seen.has(t.id));
  }, [board]);

  return (
    <div className="flex flex-wrap items-center gap-2 border-b border-border-hairline px-4 py-2">
      <NewTaskControl />
      {board?.source.kind === "http" ? (
        <Segmented
          label="Whose tasks"
          value={view.scope}
          onChange={(scope) => setView({ scope })}
          options={[
            { value: "mine", label: "Mine" },
            { value: "all", label: "Everyone" },
          ]}
        />
      ) : null}
      <label className="flex h-7 w-52 items-center gap-1.5 rounded-md border border-border bg-background px-2 focus-within:ring-1 focus-within:ring-ring">
        <Icon name="Search" className="text-muted-foreground" />
        <input
          value={view.query}
          onChange={(e) => setView({ query: e.target.value })}
          onKeyDown={(e) => {
            if (e.key === "Escape") setView({ query: "" });
          }}
          placeholder="Search or #number"
          aria-label="Search tasks"
          className="min-w-0 flex-1 bg-transparent text-xs outline-none placeholder:text-muted-foreground"
        />
      </label>
      <select
        value={view.tag ?? ""}
        onChange={(e) => setView({ tag: e.target.value === "" ? null : e.target.value })}
        aria-label="Tag"
        className="h-7 cursor-pointer rounded-md border border-border bg-background px-2 text-xs text-foreground outline-none focus-visible:ring-1 focus-visible:ring-ring"
      >
        <option value="">All tags</option>
        {usedTags.map((t) => (
          <option key={t.id} value={t.id}>
            {t.name}
          </option>
        ))}
      </select>

      <div className="ml-auto flex items-center gap-1">
        {board ? (
          <span className="mr-2 hidden items-center gap-3 text-xs text-muted-foreground xl:flex">
            <span className="inline-flex items-center gap-1.5">
              <span className={cn("size-1.5 rounded-full", LANE_DOT.me)} />
              Need you <b className="font-medium tabular-nums text-foreground">{counts.me}</b>
            </span>
            <span className="inline-flex items-center gap-1.5">
              <span className={cn("size-1.5 rounded-full", LANE_DOT.work)} />
              Agents running <b className="font-medium tabular-nums text-foreground">{counts.agents}</b>
            </span>
          </span>
        ) : null}
        {board ? <ModelRules needsSetup={board.setup.projectId === null} /> : null}
        {board ? <AutopilotControl board={board} /> : null}
        <Button size="icon" variant="ghost" onClick={onRefresh} aria-label="Refresh" title="Refresh">
          <Icon name="RotateCcw" className={cn(isFetching && "animate-spin [animation-direction:reverse]")} />
        </Button>
      </div>
    </div>
  );
}

function NewTaskControl() {
  const create = experimental_useRpcMutation({ contract: rpcContract, method: "createTask" });
  const openTask = useOpenTask();
  const [title, setTitle] = useState("");
  const [doneWhen, setDoneWhen] = useState("");
  const [notes, setNotes] = useState("");
  const [priority, setPriority] = useState<"" | "high" | "medium" | "low">("");
  const [due, setDue] = useState("");
  const [tagsText, setTagsText] = useState("");
  const [error, setError] = useState<string | null>(null);

  const submit = (close: () => void) => {
    const cleanTitle = title.trim();
    if (cleanTitle === "") return;
    setError(null);
    const tags = tagsText
      .split(",")
      .map((t) => t.trim().toLowerCase())
      .filter(Boolean)
      .slice(0, 10);
    void create
      .mutate({
        title: cleanTitle,
        ...(doneWhen.trim() ? { doneWhen: doneWhen.trim() } : {}),
        ...(notes.trim() ? { notes: notes.trim() } : {}),
        priority: priority === "" ? null : priority,
        due: /^\d{4}-\d{2}-\d{2}$/.test(due.trim()) ? due.trim() : null,
        tags,
      })
      .then((res) => {
        setTitle("");
        setDoneWhen("");
        setNotes("");
        setPriority("");
        setDue("");
        setTagsText("");
        close();
        openTask(res.id);
      })
      .catch((err: { message?: string }) => setError(err.message ?? "Could not create task"));
  };

  return (
    <Popover
      align="start"
      width="w-[360px]"
      trigger={({ toggle, open }) => (
        <Button variant="primary" onClick={toggle} aria-expanded={open}>
          <Icon name="Plus" />
          New task
        </Button>
      )}
    >
      {({ close }) => (
        <div className="space-y-2.5">
          <div className="text-[13px] font-medium text-foreground">New task</div>
          <input
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) submit(close);
            }}
            placeholder="Task title"
            aria-label="Task title"
            autoFocus
            className="h-7 w-full rounded-md border border-border bg-background px-2 text-xs text-foreground outline-none placeholder:text-muted-foreground focus-visible:ring-1 focus-visible:ring-ring"
          />
          <textarea
            value={doneWhen}
            onChange={(e) => setDoneWhen(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) submit(close);
            }}
            placeholder="Done when (clear result for the agent)"
            aria-label="Done when"
            rows={2}
            className="block w-full resize-y rounded-md border border-border bg-background px-2 py-1.5 text-xs leading-4 text-foreground outline-none placeholder:text-muted-foreground focus-visible:ring-1 focus-visible:ring-ring"
          />
          <div className="grid grid-cols-2 gap-2">
            <select
              value={priority}
              onChange={(e) => setPriority(e.target.value as "" | "high" | "medium" | "low")}
              aria-label="Priority"
              className="h-7 rounded-md border border-border bg-background px-2 text-xs text-foreground outline-none focus-visible:ring-1 focus-visible:ring-ring"
            >
              <option value="">No priority</option>
              <option value="high">High priority</option>
              <option value="medium">Medium priority</option>
              <option value="low">Low priority</option>
            </select>
            <input
              type="date"
              value={due}
              onChange={(e) => setDue(e.target.value)}
              aria-label="Due date"
              className="h-7 rounded-md border border-border bg-background px-2 text-xs text-foreground outline-none focus-visible:ring-1 focus-visible:ring-ring"
            />
          </div>
          <input
            value={tagsText}
            onChange={(e) => setTagsText(e.target.value)}
            placeholder="Tags (comma-separated)"
            aria-label="Tags"
            className="h-7 w-full rounded-md border border-border bg-background px-2 text-xs text-foreground outline-none placeholder:text-muted-foreground focus-visible:ring-1 focus-visible:ring-ring"
          />
          <textarea
            value={notes}
            onChange={(e) => setNotes(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) submit(close);
            }}
            placeholder="Notes (optional)"
            aria-label="Notes"
            rows={2}
            className="block w-full resize-y rounded-md border border-border bg-background px-2 py-1.5 text-xs leading-4 text-foreground outline-none placeholder:text-muted-foreground focus-visible:ring-1 focus-visible:ring-ring"
          />
          {error ? <p className="text-xs text-destructive">{error}</p> : null}
          <div className="flex items-center justify-end gap-1.5 pt-0.5">
            <Button variant="ghost" size="xs" onClick={close}>
              Cancel
            </Button>
            <Button variant="primary" size="xs" disabled={title.trim() === "" || create.isPending} onClick={() => submit(close)}>
              {create.isPending ? "Creating…" : "Create"}
            </Button>
          </div>
        </div>
      )}
    </Popover>
  );
}

function ModelRules({ needsSetup }: { needsSetup: boolean }) {
  const panel = experimental_useAppPanel();
  return (
    <Button
      variant="ghost"
      onClick={() => panel.openTab({ tab: RULES_TAB })}
      title={needsSetup ? "Pick a project for agent threads, edit model rules, and configure autopilot" : "Which model takes which task, and the autopilot"}
    >
      <Icon name="Brain" />
      Rules
      {needsSetup ? <span className="size-1.5 rounded-full bg-warning" aria-label="Setup needed" /> : null}
    </Button>
  );
}

function AutopilotControl({ board }: { board: Board }) {
  const mutation = experimental_useRpcMutation({ contract: rpcContract, method: "setAutopilot" });
  const a = board.autopilot;
  return (
    <Popover
      width="w-[340px]"
      trigger={({ toggle, open }) => (
        <button
          type="button"
          onClick={toggle}
          aria-expanded={open}
          className={cn(
            "inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-md px-2 text-xs font-medium transition-colors hover:bg-state-hover",
            a.enabled ? "text-foreground" : "text-muted-foreground",
          )}
        >
          <span className={cn("size-1.5 rounded-full", a.enabled ? "bg-success" : "bg-muted-foreground/40")} />
          Autopilot {a.enabled ? `· ${a.running}/${a.maxAgents}` : "off"}
        </button>
      )}
    >
      <div className="space-y-3">
        <div className="flex items-center gap-3">
          <div className="min-w-0 flex-1">
            <div className="text-[13px] font-medium">Autopilot</div>
            <div className="text-xs leading-4 text-muted-foreground">
              Every 5 minutes it hands your next queued task to an agent.
            </div>
          </div>
          <Switch
            label="Autopilot"
            checked={a.enabled}
            disabled={mutation.isPending}
            onChange={(enabled) => void mutation.mutate({ enabled })}
          />
        </div>
        <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5 text-xs">
          <dt className="text-muted-foreground">Agents at once</dt>
          <dd className="tabular-nums">
            {a.running} of {a.maxAgents}
          </dd>
          <dt className="text-muted-foreground">Started today</dt>
          <dd className="tabular-nums">
            {a.startedToday} of {a.dailyLimit}
          </dd>
          <dt className="text-muted-foreground">Next up</dt>
          <dd className="truncate">{a.nextCandidate ? `#${a.nextCandidate.id} ${a.nextCandidate.title}` : "nothing eligible"}</dd>
        </dl>
        <p className="text-[11px] leading-4 text-muted-foreground">
          It takes only your To do tasks that have “Done when” filled in: high priority and nearest due date first. A
          task an agent already took in the last day is skipped. Sends, spending and purchases still come to you for a
          yes.
        </p>
      </div>
    </Popover>
  );
}

// ---- Columns and cards ------------------------------------------------------------

function Column({
  lane,
  tasks,
  loading,
  selectedId,
  showOwner,
}: {
  lane: Lane;
  tasks: Task[];
  loading: boolean;
  selectedId: number | null;
  showOwner: boolean;
}) {
  const meta = LANE_META[lane];
  return (
    <section aria-label={meta.title} className="flex min-w-[220px] flex-1 basis-0 flex-col rounded-xl bg-muted/45">
      <header className="flex items-center gap-2 whitespace-nowrap px-3 pb-2 pt-2.5" title={meta.hint}>
        <span className={cn("size-2 shrink-0 rounded-full", LANE_DOT[lane])} />
        <h2 className="truncate text-[13px] font-medium text-foreground">{meta.title}</h2>
        <span className="text-xs tabular-nums text-muted-foreground">{loading ? "" : tasks.length}</span>
      </header>
      <div className="flex min-h-0 flex-1 flex-col gap-1.5 overflow-y-auto px-1.5 pb-1.5">
        {loading ? (
          Array.from({ length: 3 }, (_, i) => <div key={i} className="h-[72px] animate-pulse rounded-lg bg-card/70" />)
        ) : tasks.length === 0 ? (
          <div className="mx-0.5 rounded-lg border border-dashed border-border px-3 py-6 text-center text-xs text-muted-foreground">
            {EMPTY[lane]}
          </div>
        ) : (
          tasks.map((task) => (
            <TaskCard key={task.id} task={task} selected={task.id === selectedId} showOwner={showOwner} />
          ))
        )}
      </div>
    </section>
  );
}

const EMPTY: Record<Lane, string> = {
  queue: "The queue is empty",
  work: "Nothing is in progress",
  me: "Nothing needs you",
  others: "Not waiting on anyone",
  done: "Nothing closed this week",
};

function TaskCard({ task, selected, showOwner }: { task: Task; selected: boolean; showOwner: boolean }) {
  const open = useOpenTask();
  const now = useNow();
  const run = task.run;
  const activate = () => open(task.id);
  return (
    <div
      role="button"
      tabIndex={0}
      data-selected={selected}
      onClick={activate}
      onKeyDown={(e: KeyboardEvent) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          activate();
        }
      }}
      className={cn(
        "group relative cursor-pointer rounded-lg border border-border-hairline bg-card px-3 py-2.5 text-left shadow-xs outline-none transition-colors duration-150 hover:border-border hover:duration-0 focus-visible:ring-1 focus-visible:ring-ring",
        selected && "border-foreground/25 bg-surface-selected",
      )}
    >
      <div className="flex items-start gap-2">
        <PriorityGlyph priority={task.priority} />
        <div className="line-clamp-2 min-w-0 flex-1 text-[13px] font-medium leading-[18px] text-foreground">
          {task.title}
        </div>
        {task.lane === "queue" ? <QuickStart task={task} /> : null}
      </div>
      <LaneLine task={task} run={run} now={now} />
      <div className="mt-2 flex items-center gap-1.5 whitespace-nowrap text-[11px] tabular-nums text-muted-foreground">
        <span className="shrink-0">#{task.id}</span>
        {task.due && task.lane !== "done" ? (
          <span className={cn("shrink-0", task.overdue && "font-medium text-destructive")}>{dueText(task.due)}</span>
        ) : null}
        {task.lane === "done" && task.doneAt ? <span className="shrink-0">{formatDay(task.doneAt)}</span> : null}
        {task.tags[0] ? <span className="min-w-0 truncate">{task.tags[0]}</span> : null}
        <span className="ml-auto flex shrink-0 items-center gap-1.5">
          {showOwner && !task.mine && task.ownerName ? (
            <span className="max-w-[80px] truncate" title={task.ownerName}>
              {task.ownerName.split(" ")[0]}
            </span>
          ) : null}
          {task.commentCount > 0 ? (
            <span className="inline-flex items-center gap-0.5">
              <Icon name="MessageSquare" className="size-3" />
              {task.commentCount}
            </span>
          ) : null}
        </span>
      </div>
    </div>
  );
}

/** One line under the title that says what matters in this lane. */
function LaneLine({ task, run, now }: { task: Task; run: Run | null; now: number }) {
  if (task.lane === "me" && run !== null) {
    const text =
      run.state === "needs_you"
        ? run.interaction
          ? "Waiting for your decision in the thread"
          : run.question
        : run.state === "check"
          ? `Check the result${run.summary ? `: ${run.summary}` : ""}`
          : run.state === "review"
            ? `Stopped without a result${run.note ? `: ${run.note}` : ""}`
            : `The thread failed${run.note ? `: ${run.note}` : ""}`;
    const icon =
      run.state === "needs_you" ? "MessageQuestion" : run.state === "check" ? "CircleCheck" : run.state === "review" ? "Eye" : "AlertCircle";
    return (
      <div className="mt-1.5 flex items-start gap-1.5 rounded-md bg-warning/10 px-2 py-1.5 text-xs leading-4 text-foreground">
        <Icon name={icon} className="mt-px text-warning" />
        <span className="line-clamp-3 min-w-0">{text}</span>
        {!run.seen ? <span className="ml-auto mt-1 size-1.5 shrink-0 rounded-full bg-warning" aria-label="New" /> : null}
      </div>
    );
  }
  if (task.lane === "work" && run?.state === "asking_agent") {
    return (
      <div className="mt-1.5 space-y-1">
        <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
          <LiveDot />
          <AgentAvatar providerId={run.providerId} />
          <span className="font-medium text-foreground">{run.modelLabel}</span>
          <Icon name="ArrowRight" className="size-3" />
          <span className="font-medium text-foreground">{run.helperLabel ?? "agent"}</span>
        </div>
        {run.question ? <div className="line-clamp-2 text-xs leading-4 text-muted-foreground">Asked: {run.question}</div> : null}
      </div>
    );
  }
  if (task.lane === "others" && run?.state === "waiting" && run.wait !== null) {
    const w = run.wait;
    const what =
      w.on === "task"
        ? `Waits for #${w.taskId}${w.taskTitle ? ` ${w.taskTitle}` : ""}`
        : w.on === "time"
          ? `Waits until ${w.until ? fmtMoment(w.until) : "later"}`
          : `Waits: ${w.event}`;
    return (
      <div className="mt-1.5 space-y-1">
        <div className="flex items-start gap-1.5 text-xs leading-4 text-foreground">
          <Icon name={w.on === "task" ? "GitMerge" : w.on === "time" ? "Clock" : "TimeSchedule"} className="mt-px text-muted-foreground" />
          <span className="line-clamp-2 min-w-0">{what}</span>
        </div>
        <div className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
          <AgentAvatar providerId={run.providerId} className="size-3" />
          {run.modelLabel} · wakes up by itself
        </div>
      </div>
    );
  }
  if (task.lane === "work" && run?.state === "running") {
    return (
      <div className="mt-1.5 space-y-1">
        <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
          <LiveDot />
          <AgentAvatar providerId={run.providerId} />
          <span className="font-medium text-foreground">{run.modelLabel}</span>
          <span>· {elapsed(run.startedAt, now)}</span>
        </div>
        {run.note ? <div className="line-clamp-2 text-xs leading-4 text-muted-foreground">{run.note}</div> : null}
      </div>
    );
  }
  if (task.lane === "work") {
    return (
      <div className="mt-1.5 flex items-center gap-1.5 text-xs text-muted-foreground">
        <Icon name="UserRound" className="size-3" />
        {task.mine ? "You’re on it" : `${task.ownerName?.split(" ")[0] ?? "Owner"} is on it`}
      </div>
    );
  }
  if (task.lane === "done" && run?.state === "done") {
    return (
      <div className="mt-1.5 space-y-1">
        <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
          <AgentAvatar providerId={run.providerId} />
          <span>{run.modelLabel}</span>
          {!run.seen ? <Pill className="bg-success/15 text-success">new</Pill> : null}
        </div>
        {run.summary ? <div className="line-clamp-2 text-xs leading-4 text-muted-foreground">{run.summary}</div> : null}
      </div>
    );
  }
  if (task.lane === "others" && task.origin) {
    return <div className="mt-1 truncate text-xs text-muted-foreground">{task.origin}</div>;
  }
  return null;
}

export function fmtMoment(ms: number): string {
  return new Date(ms).toLocaleString("en-US", { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false });
}

function QuickStart({ task }: { task: Task }) {
  const start = experimental_useRpcMutation({ contract: rpcContract, method: "start" });
  const [failed, setFailed] = useState<string | null>(null);
  const onClick = (e: MouseEvent) => {
    e.stopPropagation();
    setFailed(null);
    start.mutate({ id: task.id }).catch((error: { message?: string }) => setFailed(error.message ?? "Did not start"));
  };
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={start.isPending}
      title={failed ?? `Hand to an agent: ${task.suggestion.modelLabel}, ${task.suggestion.why}`}
      aria-label="Hand to an agent"
      className={cn(
        "-mr-1 -mt-0.5 inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-md text-muted-foreground opacity-0 transition-opacity hover:bg-state-hover hover:text-foreground focus-visible:opacity-100 group-hover:opacity-100",
        (start.isPending || failed) && "opacity-100",
        failed && "text-destructive",
      )}
    >
      <Icon name={start.isPending ? "Loading" : failed ? "AlertCircle" : "Play"} className={cn(start.isPending && "animate-spin")} />
    </button>
  );
}
