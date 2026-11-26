// The task beside the board, in bb's side panel: what to do, the agent's
// state with the one action that fits it, details and activity.
import {
  Markdown,
  ThreadChat,
  UrlLink,
  experimental_DetailRow as DetailRow,
  experimental_ProviderModelPicker as ProviderModelPicker,
  experimental_copyToClipboard,
  experimental_useAppPanel,
  experimental_useRpcMutation,
  experimental_useRpcQuery,
  useBbNavigate,
  type ExperimentalProviderModelPickerValue,
  type PluginNavPanelProps,
} from "@get-bb/plugin-sdk/app";
import { useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { rpcContract, type HubEvent, type HubStatus, type Run, type SourceInfo, type Task } from "../contract";
import { LANE_META, dueText, elapsed, formatDay, safeHttpUrl } from "../lib/logic";
import { taskIdFromSubPath } from "../lib/view";
import { AgentAvatar, LANE_DOT, LiveDot, fmtMoment } from "./board";
import { Button, Icon, Pill, PriorityGlyph, Textarea, cn, useNow } from "./ui";

export const AGENT_TAB = {
  id: "agent",
  context: { kind: "nav-panel", panelId: "board" },
  availability: "fixed",
} as const;

const STATUS_LABEL: Record<HubStatus, string> = {
  todo: "To do",
  doing: "In progress",
  waiting: "Waiting",
  done: "Done",
};

function useTask(subPath: string) {
  const id = taskIdFromSubPath(subPath);
  const query = experimental_useRpcQuery({
    contract: rpcContract,
    method: "task",
    input: { id: id ?? 1 },
    enabled: id !== null,
  });
  return { id, ...query };
}

// ---- Task tab -------------------------------------------------------------------

export function TaskTab({ subPath }: PluginNavPanelProps) {
  const { id, data, error, isLoading } = useTask(subPath);
  const markSeen = experimental_useRpcMutation({ contract: rpcContract, method: "markSeen" });
  const seenRun = useRef<number | null>(null);
  const [editingTaskId, setEditingTaskId] = useState<number | null>(null);
  const run = data?.task.run ?? null;
  useEffect(() => {
    if (run !== null && !run.seen && seenRun.current !== run.updatedAt) {
      seenRun.current = run.updatedAt;
      void markSeen.mutate({ id: run.taskId }).catch(() => undefined);
    }
  }, [run, markSeen]);

  if (id === null) {
    return <Empty icon="Columns2" text="Pick a task on the board." />;
  }
  if (data === undefined) {
    return isLoading ? (
      <div className="space-y-3 p-4">
        <div className="h-4 w-24 animate-pulse rounded bg-muted" />
        <div className="h-6 w-4/5 animate-pulse rounded bg-muted" />
        <div className="h-24 animate-pulse rounded-lg bg-muted" />
      </div>
    ) : (
      <Empty icon="AlertCircle" text={`Task #${id} did not load${error ? `: ${error.message}` : ""}`} />
    );
  }
  const { task, events, source } = data;
  const editing = editingTaskId === task.id;
  return (
    <div key={task.id} className="h-full min-h-0 overflow-y-auto">
      <div className="space-y-5 px-4 pb-8 pt-3">
        <TaskHeader
          task={task}
          source={source}
          editing={editing}
          onToggleEdit={() => setEditingTaskId(editing ? null : task.id)}
        />
        {editing ? (
          <EditTaskForm task={task} onClose={() => setEditingTaskId(null)} />
        ) : (
          <>
            <AgentBlock key={task.run?.id ?? "none"} task={task} />
            <DoneWhen text={task.doneWhen} />
            <Details task={task} source={source} />
            {task.notes?.trim() ? <Notes text={task.notes} /> : null}
            {task.links.length > 0 ? <Links task={task} /> : null}
            {data.runs.length > 0 ? <Runs runs={data.runs} /> : null}
            <History taskId={task.id} events={events} source={source} />
          </>
        )}
      </div>
    </div>
  );
}

function TaskHeader({
  task,
  source,
  editing,
  onToggleEdit,
}: {
  task: Task;
  source: SourceInfo;
  editing: boolean;
  onToggleEdit: () => void;
}) {
  const setStatus = experimental_useRpcMutation({ contract: rpcContract, method: "setStatus" });
  const remove = experimental_useRpcMutation({ contract: rpcContract, method: "deleteTask" });
  const navigate = useBbNavigate();
  const [confirmDelete, setConfirmDelete] = useState(false);
  useEffect(() => {
    setConfirmDelete(false);
  }, [task.id]);
  const taskHref = source.taskUrl ? safeHttpUrl(source.taskUrl.replace(/\{id\}/g, String(task.id))) : null;
  return (
    <header className="space-y-1.5">
      <div className="flex items-center gap-2 text-xs text-muted-foreground">
        <span className="tabular-nums">#{task.id}</span>
        <span className="inline-flex items-center gap-1.5">
          <span className={cn("size-1.5 rounded-full", LANE_DOT[task.lane])} />
          {LANE_META[task.lane].title}
        </span>
        <span className="ml-auto inline-flex items-center gap-1">
          <select
            value={task.status}
            disabled={setStatus.isPending}
            onChange={(e) => void setStatus.mutate({ id: task.id, status: e.target.value as HubStatus }).catch(() => undefined)}
            aria-label="Task status"
            className="h-6 cursor-pointer rounded-md border border-border bg-background px-1.5 text-xs text-foreground outline-none focus-visible:ring-1 focus-visible:ring-ring"
          >
            {(Object.keys(STATUS_LABEL) as HubStatus[]).map((s) => (
              <option key={s} value={s}>
                {STATUS_LABEL[s]}
              </option>
            ))}
          </select>
          <Button
            size="icon"
            variant="ghost"
            className="size-6"
            onClick={onToggleEdit}
            title={editing ? "Close editor" : "Edit task"}
            aria-label={editing ? "Close editor" : "Edit task"}
          >
            <Icon name={editing ? "X" : "Edit"} />
          </Button>
          {source.kind === "local" ? (
            confirmDelete ? (
              <span className="inline-flex items-center gap-1">
                <Button
                  size="xs"
                  variant="danger"
                  disabled={remove.isPending}
                  onClick={() =>
                    void remove
                      .mutate({ id: task.id })
                      .then(() => {
                        navigate.toPluginPanel("board");
                      })
                      .catch(() => undefined)
                  }
                >
                  Delete?
                </Button>
                <Button size="xs" variant="ghost" onClick={() => setConfirmDelete(false)}>
                  No
                </Button>
              </span>
            ) : (
              <Button
                size="icon"
                variant="ghost"
                className="size-6"
                onClick={() => setConfirmDelete(true)}
                title="Delete task"
                aria-label="Delete task"
              >
                <Icon name="Trash2" />
              </Button>
            )
          ) : null}
          {taskHref ? (
            <UrlLink
              href={taskHref}
              className="inline-flex size-6 items-center justify-center rounded-md hover:bg-state-hover hover:text-foreground"
              title="Open in source"
              aria-label="Open in source"
            >
              <Icon name="ExternalLink" />
            </UrlLink>
          ) : null}
        </span>
      </div>
      {remove.error ? <p className="text-xs text-destructive">{remove.error.message}</p> : null}
      <h2 className="flex items-start gap-2 text-[15px] font-semibold leading-snug text-foreground">
        <PriorityGlyph priority={task.priority} />
        <span>{task.title}</span>
      </h2>
    </header>
  );
}

function EditTaskForm({ task, onClose }: { task: Task; onClose: () => void }) {
  const update = experimental_useRpcMutation({ contract: rpcContract, method: "updateTask" });
  const [title, setTitle] = useState(task.title);
  const [doneWhen, setDoneWhen] = useState(task.doneWhen ?? "");
  const [notes, setNotes] = useState(task.notes ?? "");
  const [priority, setPriority] = useState<"" | "high" | "medium" | "low">(task.priority ?? "");
  const [due, setDue] = useState(task.due ?? "");
  const [tagsText, setTagsText] = useState(task.tags.join(", "));
  const [error, setError] = useState<string | null>(null);

  const save = () => {
    const cleanTitle = title.trim();
    if (cleanTitle === "") return;
    setError(null);
    const tags = tagsText
      .split(",")
      .map((t) => t.trim().toLowerCase())
      .filter(Boolean)
      .slice(0, 10);
    void update
      .mutate({
        id: task.id,
        title: cleanTitle,
        doneWhen: doneWhen.trim() || null,
        notes: notes.trim() || null,
        priority: priority === "" ? null : priority,
        due: /^\d{4}-\d{2}-\d{2}$/.test(due.trim()) ? due.trim() : null,
        tags,
      })
      .then(() => onClose())
      .catch((err: { message?: string }) => setError(err.message ?? "Could not save task"));
  };

  return (
    <section className="space-y-2.5 rounded-xl border border-border bg-card p-3">
      <div className="space-y-1">
        <SectionLabel>Title</SectionLabel>
        <input
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          className="h-7 w-full rounded-md border border-border bg-background px-2 text-xs text-foreground outline-none focus-visible:ring-1 focus-visible:ring-ring"
        />
      </div>
      <div className="space-y-1">
        <SectionLabel>Done when</SectionLabel>
        <Textarea value={doneWhen} onChange={(e) => setDoneWhen(e.target.value)} onSubmit={save} className="min-h-[56px]" />
      </div>
      <div className="grid grid-cols-2 gap-2">
        <div className="space-y-1">
          <SectionLabel>Priority</SectionLabel>
          <select
            value={priority}
            onChange={(e) => setPriority(e.target.value as "" | "high" | "medium" | "low")}
            className="h-7 w-full rounded-md border border-border bg-background px-2 text-xs text-foreground outline-none focus-visible:ring-1 focus-visible:ring-ring"
          >
            <option value="">None</option>
            <option value="high">High</option>
            <option value="medium">Medium</option>
            <option value="low">Low</option>
          </select>
        </div>
        <div className="space-y-1">
          <SectionLabel>Due</SectionLabel>
          <input
            type="date"
            value={due}
            onChange={(e) => setDue(e.target.value)}
            className="h-7 w-full rounded-md border border-border bg-background px-2 text-xs text-foreground outline-none focus-visible:ring-1 focus-visible:ring-ring"
          />
        </div>
      </div>
      <div className="space-y-1">
        <SectionLabel>Tags</SectionLabel>
        <input
          value={tagsText}
          onChange={(e) => setTagsText(e.target.value)}
          placeholder="comma-separated"
          className="h-7 w-full rounded-md border border-border bg-background px-2 text-xs text-foreground outline-none focus-visible:ring-1 focus-visible:ring-ring"
        />
      </div>
      <div className="space-y-1">
        <SectionLabel>Notes</SectionLabel>
        <Textarea value={notes} onChange={(e) => setNotes(e.target.value)} onSubmit={save} className="min-h-[84px]" />
      </div>
      {error ? <p className="text-xs text-destructive">{error}</p> : null}
      <div className="flex items-center justify-end gap-1.5">
        <Button size="xs" variant="ghost" onClick={onClose}>
          Cancel
        </Button>
        <Button size="xs" variant="primary" disabled={title.trim() === "" || update.isPending} onClick={save}>
          {update.isPending ? "Saving…" : "Save"}
        </Button>
      </div>
    </section>
  );
}

function DoneWhen({ text }: { text: string | null }) {
  return (
    <section className="space-y-1.5">
      <SectionLabel>Done when</SectionLabel>
      <div
        className={cn(
          "rounded-lg border border-border-hairline px-3 py-2.5 text-[13px] leading-5",
          text?.trim() ? "bg-muted/40 text-foreground" : "text-muted-foreground",
        )}
      >
        {text?.trim() || "Not set. The agent will first ask you what result is needed."}
      </div>
    </section>
  );
}

function Details({ task, source }: { task: Task; source: SourceInfo }) {
  return (
    <section className="space-y-1">
      <SectionLabel>Details</SectionLabel>
      <div className="space-y-0.5">
        {source.kind === "http" ? (
          <DetailRow label="Owner" icon="UserRound">
            {task.ownerName ?? "—"}
          </DetailRow>
        ) : null}
        <DetailRow label="Due" icon="Calendar">
          {task.due ? (
            <span className={cn(task.overdue && "text-destructive")}>
              {dueText(task.due)}
            </span>
          ) : (
            "—"
          )}
        </DetailRow>
        {task.tags.length > 0 ? (
          <DetailRow label="Tags" icon="Layers">
            <span className="flex flex-wrap gap-1">
              {task.tags.map((t) => (
                <Pill key={t}>{t}</Pill>
              ))}
            </span>
          </DetailRow>
        ) : null}
        {task.origin ? (
          <DetailRow label="Source" icon="Info">
            {task.origin}
            {task.originDate ? ` · ${formatDay(task.originDate)}` : ""}
          </DetailRow>
        ) : null}
      </div>
    </section>
  );
}

function Notes({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  const long = text.length > 420 || text.split("\n").length > 7;
  return (
    <section className="space-y-1.5">
      <SectionLabel>Notes</SectionLabel>
      <div className={cn("relative text-[13px] leading-5", long && !open && "max-h-[140px] overflow-hidden")}>
        <Markdown content={text} className="text-[13px]" />
        {long && !open ? (
          <div className="pointer-events-none absolute inset-x-0 bottom-0 h-10 bg-gradient-to-t from-background" />
        ) : null}
      </div>
      {long ? (
        <Button variant="ghost" size="xs" className="-ml-2" onClick={() => setOpen((v) => !v)}>
          {open ? "Show less" : "Show all"}
        </Button>
      ) : null}
    </section>
  );
}

function Links({ task }: { task: Task }) {
  const safeLinks = task.links
    .map((l) => {
      const href = safeHttpUrl(l.url);
      return href === null ? null : { href, label: l.label };
    })
    .filter((l): l is { href: string; label: string | null } => l !== null);
  if (safeLinks.length === 0) return null;
  return (
    <section className="space-y-1.5">
      <SectionLabel>Links</SectionLabel>
      <ul className="space-y-1">
        {safeLinks.map((l) => (
          <li key={l.href} className="flex items-center gap-1.5 text-[13px]">
            <Icon name="Link" className="text-muted-foreground" />
            <UrlLink href={l.href} className="truncate text-foreground underline-offset-2 hover:underline">
              {l.label || l.href}
            </UrlLink>
          </li>
        ))}
      </ul>
    </section>
  );
}

function History({ taskId, events, source }: { taskId: number; events: HubEvent[]; source: SourceInfo }) {
  const comment = experimental_useRpcMutation({ contract: rpcContract, method: "comment" });
  const [text, setText] = useState("");
  const shown = events.filter((e) => e.kind === "comment" || e.kind === "created" || e.kind === "status").slice(-30);
  const send = () => {
    const value = text.trim();
    if (value === "") return;
    void comment
      .mutate({ id: taskId, text: value })
      .then(() => setText(""))
      .catch(() => undefined);
  };
  return (
    <section className="space-y-2">
      <SectionLabel>Activity</SectionLabel>
      <ol className="space-y-2.5">
        {shown.map((e) => (
          <li key={e.id} className="flex gap-2.5">
            <span className="mt-1.5 size-1.5 shrink-0 rounded-full bg-muted-foreground/40" />
            <div className="min-w-0 flex-1">
              <div className="text-[11px] text-muted-foreground">
                {e.actor ?? (source.kind === "http" ? "API" : "Board")} · {formatWhen(e.at)}
                {e.kind === "created" ? " · created the task" : ""}
              </div>
              {e.text ? (
                <div className="mt-0.5 whitespace-pre-wrap break-words text-[13px] leading-5 text-foreground">
                  {e.text}
                </div>
              ) : null}
            </div>
          </li>
        ))}
      </ol>
      <div className="space-y-1.5">
        <Textarea
          value={text}
          onChange={(e) => setText(e.target.value)}
          onSubmit={send}
          placeholder="Add a comment"
          className="min-h-[52px]"
        />
        <div className="flex justify-end">
          <Button size="xs" disabled={text.trim() === "" || comment.isPending} onClick={send}>
            Comment
          </Button>
        </div>
      </div>
    </section>
  );
}

const RUN_STATE_LABEL: Record<Run["state"], string> = {
  running: "working",
  asking_agent: "asked another agent",
  waiting: "waiting",
  needs_you: "asked you",
  check: "result to check",
  review: "stopped without a result",
  done: "done",
  failed: "failed",
  handed_off: "handed off",
  stopped: "stopped",
};

function Runs({ runs }: { runs: Run[] }) {
  const navigate = useBbNavigate();
  return (
    <section className="space-y-1.5">
      <SectionLabel>Agent runs</SectionLabel>
      <ul className="space-y-1">
        {runs.map((r) => (
          <li key={r.id}>
            <button
              type="button"
              disabled={r.threadId === null}
              onClick={() => r.threadId && navigate.toThread(r.threadId)}
              className="flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs hover:bg-state-hover disabled:cursor-default"
            >
              <AgentAvatar providerId={r.providerId} />
              <span className="font-medium text-foreground">{r.modelLabel}</span>
              <span className="text-muted-foreground">{RUN_STATE_LABEL[r.state]}</span>
              <span className="ml-auto tabular-nums text-muted-foreground">{formatWhen(r.startedAt)}</span>
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}

// ---- The agent block: one state, one action -----------------------------------------

function AgentBlock({ task }: { task: Task }) {
  const run = task.run;
  if (
    run === null ||
    run.state === "stopped" ||
    run.state === "handed_off" ||
    (run.state === "done" && task.status !== "done")
  ) {
    return <StartAgent task={task} previous={run} />;
  }
  switch (run.state) {
    case "running":
      return <Running task={task} run={run} />;
    case "asking_agent":
      return <AskingAgent task={task} run={run} />;
    case "waiting":
      return <Waiting task={task} run={run} />;
    case "needs_you":
      return <Question task={task} run={run} />;
    case "check":
      return <Check task={task} run={run} />;
    case "review":
      return <Review task={task} run={run} />;
    case "failed":
      return <Failed task={task} run={run} />;
    case "done":
      return <Result task={task} run={run} />;
  }
}

function AskingAgent({ task, run }: { task: Task; run: Run }) {
  const now = useNow(15_000);
  const stop = experimental_useRpcMutation({ contract: rpcContract, method: "stop" });
  const navigate = useBbNavigate();
  return (
    <Box tone="work">
      <BoxTitle icon={<LiveDot />} aside={elapsed(run.updatedAt, now)}>
        Asked another agent
      </BoxTitle>
      <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
        <AgentAvatar providerId={run.providerId} />
        <span className="text-foreground">{run.modelLabel}</span>
        <Icon name="ArrowRight" className="size-3" />
        <span className="text-foreground">{run.helperLabel ?? "agent"}</span>
      </div>
      {run.question ? <p className="text-[13px] leading-5 text-foreground">{run.question}</p> : null}
      <p className="text-[11px] leading-4 text-muted-foreground">The answer goes back to the first agent by itself.</p>
      <div className="flex items-center gap-2">
        {run.helperThreadId ? (
          <Button onClick={() => navigate.toThread(run.helperThreadId!)}>
            <Icon name="MessageSquare" />
            Helper thread
          </Button>
        ) : null}
        <Button variant="danger" disabled={stop.isPending} onClick={() => void stop.mutate({ id: task.id }).catch(() => undefined)}>
          Stop
        </Button>
      </div>
    </Box>
  );
}

function Waiting({ task, run }: { task: Task; run: Run }) {
  const wake = experimental_useRpcMutation({ contract: rpcContract, method: "wake" });
  const stop = experimental_useRpcMutation({ contract: rpcContract, method: "stop" });
  const [note, setNote] = useState("");
  const w = run.wait;
  const what =
    w === null
      ? "Waiting"
      : w.on === "task"
        ? `Waits for task #${w.taskId}${w.taskTitle ? ` «${w.taskTitle}»` : ""} to be done`
        : w.on === "time"
          ? `Waits until ${w.until ? fmtMoment(w.until) : "later"}`
          : `Waits for: ${w.event}`;
  return (
    <Box tone="plain">
      <BoxTitle icon={<Icon name={w?.on === "task" ? "GitMerge" : w?.on === "time" ? "Clock" : "TimeSchedule"} className="text-muted-foreground" />}>
        {what}
      </BoxTitle>
      {w?.why ? <p className="text-[13px] leading-5 text-foreground">{w.why}</p> : null}
      <p className="text-[11px] leading-4 text-muted-foreground">
        {w?.on === "event"
          ? w.until
            ? `The agent checks again on ${fmtMoment(w.until)}. Wake it earlier if it has happened.`
            : "Wake the agent when it has happened."
          : "The agent wakes up by itself when the wait is over."}
      </p>
      <Textarea
        value={note}
        onChange={(e) => setNote(e.target.value)}
        onSubmit={() => void wake.mutate({ id: task.id, text: note }).then(() => setNote("")).catch(() => undefined)}
        placeholder="What happened (optional)"
        className="min-h-[44px]"
      />
      <div className="flex items-center gap-2">
        <Button variant="primary" disabled={wake.isPending} onClick={() => void wake.mutate({ id: task.id, text: note }).then(() => setNote("")).catch(() => undefined)}>
          Wake now
        </Button>
        <Button variant="danger" disabled={stop.isPending} onClick={() => void stop.mutate({ id: task.id }).catch(() => undefined)}>
          Stop
        </Button>
        <span className="ml-auto">
          <ModelLine run={run} />
        </span>
      </div>
    </Box>
  );
}

function Check({ task, run }: { task: Task; run: Run }) {
  const accept = experimental_useRpcMutation({ contract: rpcContract, method: "accept" });
  const [rework, setRework] = useState(false);
  const openAgent = useOpenAgentTab();
  return (
    <Box tone="attention">
      <BoxTitle icon={<Icon name="CircleCheck" className="text-warning" />} aside={formatWhen(run.updatedAt)}>
        Check the result
      </BoxTitle>
      {run.summary ? (
        <div className="text-[13px] leading-5 text-foreground">
          <Markdown content={run.summary} className="text-[13px]" />
        </div>
      ) : null}
      <ul className="space-y-1">
        {run.evidence.map((e, i) => (
          <EvidenceRow key={`${e.label}-${i}`} label={e.label} url={e.url} path={e.path} />
        ))}
      </ul>
      <div className="flex items-center gap-2">
        <Button variant="primary" disabled={accept.isPending} onClick={() => void accept.mutate({ id: task.id }).catch(() => undefined)}>
          <Icon name="Check" />
          Accept and close
        </Button>
        <Button onClick={() => setRework((v) => !v)}>Send back</Button>
        <Button variant="ghost" size="xs" className="ml-auto" onClick={openAgent}>
          Thread
        </Button>
      </div>
      {rework ? <AnswerForm task={task} placeholder="What to change" method="rework" submitLabel="Send back to the agent" /> : null}
      <ModelLine run={run} />
    </Box>
  );
}

function Box({ tone, children }: { tone: "plain" | "work" | "attention" | "success"; children: ReactNode }) {
  return (
    <section
      className={cn(
        "space-y-2.5 rounded-xl border px-3.5 py-3",
        tone === "plain" && "border-border bg-card",
        tone === "work" && "border-primary/30 bg-primary/[0.04]",
        tone === "attention" && "border-warning/50 bg-warning/[0.07]",
        tone === "success" && "border-success/40 bg-success/[0.06]",
      )}
    >
      {children}
    </section>
  );
}

function BoxTitle({ icon, children, aside }: { icon: ReactNode; children: ReactNode; aside?: ReactNode }) {
  return (
    <div className="flex items-center gap-2 text-[13px] font-medium text-foreground">
      {icon}
      <span className="min-w-0 flex-1">{children}</span>
      {aside ? <span className="text-xs font-normal text-muted-foreground">{aside}</span> : null}
    </div>
  );
}

function ModelLine({ run }: { run: Run }) {
  return (
    <span className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
      <AgentAvatar providerId={run.providerId} />
      {run.modelLabel}
      {run.reasoningLevel ? ` · ${run.reasoningLevel}` : ""}
      <span className="text-muted-foreground/70">· {run.why}</span>
    </span>
  );
}

function useOpenAgentTab() {
  const panel = experimental_useAppPanel();
  return () => panel.openTab({ tab: AGENT_TAB });
}

function StartAgent({ task, previous }: { task: Task; previous: Run | null }) {
  const start = experimental_useRpcMutation({ contract: rpcContract, method: "start" });
  const openAgent = useOpenAgentTab();
  const s = task.suggestion;
  const [custom, setCustom] = useState<ExperimentalProviderModelPickerValue | null>(null);
  const [extra, setExtra] = useState("");
  const [showExtra, setShowExtra] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const value: ExperimentalProviderModelPickerValue = custom ?? {
    providerId: s.providerId,
    model: s.model,
    reasoningLevel: (s.reasoningLevel ?? "high") as ExperimentalProviderModelPickerValue["reasoningLevel"],
  };
  const run = () => {
    setFailure(null);
    void start
      .mutate({
        id: task.id,
        ...(custom
          ? { providerId: custom.providerId, model: custom.model, reasoningLevel: custom.reasoningLevel }
          : {}),
        ...(extra.trim() ? { extra: extra.trim() } : {}),
      })
      .then(() => openAgent())
      .catch((error: { message?: string }) => setFailure(error.message ?? "The agent did not start"));
  };
  const done = task.status === "done";
  return (
    <Box tone="plain">
      <BoxTitle
        icon={<Icon name="Bot" className="text-muted-foreground" />}
        aside={previous?.state === "stopped" ? "last run was stopped" : undefined}
      >
        {done ? "Task is closed" : "Hand to an agent"}
      </BoxTitle>
      {done ? (
        <p className="text-xs text-muted-foreground">To have an agent finish it, set the status back to To do.</p>
      ) : (
        <>
          <div className="flex flex-wrap items-center gap-2">
            <ProviderModelPicker value={value} onChange={setCustom} align="start" />
            <span className="text-xs text-muted-foreground">
              {custom ? "picked by hand" : `${s.label}: ${s.why}`}
            </span>
          </div>
          {showExtra ? (
            <Textarea
              value={extra}
              onChange={(e) => setExtra(e.target.value)}
              onSubmit={run}
              placeholder="Instructions for this run (optional)"
              autoFocus
            />
          ) : null}
          {failure ? <p className="text-xs text-destructive">{failure}</p> : null}
          <div className="flex items-center gap-2">
            <Button variant="primary" disabled={start.isPending} onClick={run}>
              <Icon name={start.isPending ? "Loading" : "Play"} className={cn(start.isPending && "animate-spin")} />
              {start.isPending ? "Starting…" : "Hand to an agent"}
            </Button>
            {!showExtra ? (
              <Button variant="ghost" onClick={() => setShowExtra(true)}>
                Add instructions
              </Button>
            ) : null}
          </div>
          <p className="text-[11px] leading-4 text-muted-foreground">
            The agent works in its own bb thread and closes the task itself, with a summary and evidence. When it
            needs you, the task moves to Needs you.
          </p>
        </>
      )}
    </Box>
  );
}

function Running({ task, run }: { task: Task; run: Run }) {
  const now = useNow(15_000);
  const stop = experimental_useRpcMutation({ contract: rpcContract, method: "stop" });
  const openAgent = useOpenAgentTab();
  return (
    <Box tone="work">
      <BoxTitle icon={<LiveDot />} aside={elapsed(run.startedAt, now)}>
        Agent is working
      </BoxTitle>
      <ModelLine run={run} />
      {run.note ? <p className="text-[13px] leading-5 text-foreground">{run.note}</p> : null}
      <div className="flex items-center gap-2">
        <Button onClick={openAgent}>
          <Icon name="MessageSquare" />
          Open thread
        </Button>
        <Button variant="danger" disabled={stop.isPending} onClick={() => void stop.mutate({ id: task.id }).catch(() => undefined)}>
          Stop
        </Button>
      </div>
    </Box>
  );
}

function AnswerForm({
  task,
  placeholder,
  options = [],
  method = "answer",
  submitLabel = "Reply",
}: {
  task: Task;
  placeholder: string;
  options?: string[];
  method?: "answer" | "rework";
  submitLabel?: string;
}) {
  const mutation = experimental_useRpcMutation({ contract: rpcContract, method });
  const [text, setText] = useState("");
  const send = (value: string) => {
    const clean = value.trim();
    if (clean === "") return;
    void mutation
      .mutate({ id: task.id, text: clean })
      .then(() => setText(""))
      .catch(() => undefined);
  };
  return (
    <div className="space-y-2">
      {options.length > 0 ? (
        <div className="flex flex-wrap gap-1.5">
          {options.map((o) => (
            <Button key={o} size="xs" disabled={mutation.isPending} onClick={() => send(o)}>
              {o}
            </Button>
          ))}
        </div>
      ) : null}
      <Textarea value={text} onChange={(e) => setText(e.target.value)} onSubmit={() => send(text)} placeholder={placeholder} />
      <div className="flex items-center gap-2">
        <Button variant="primary" disabled={text.trim() === "" || mutation.isPending} onClick={() => send(text)}>
          {mutation.isPending ? "Sending…" : submitLabel}
        </Button>
        <span className="text-[11px] text-muted-foreground">⌘↵ to send. The agent picks up from here.</span>
      </div>
      {mutation.error ? <p className="text-xs text-destructive">{mutation.error.message}</p> : null}
    </div>
  );
}

function Question({ task, run }: { task: Task; run: Run }) {
  const openAgent = useOpenAgentTab();
  if (run.interaction) {
    return (
      <Box tone="attention">
        <BoxTitle icon={<Icon name="CircleQuestion" className="text-warning" />}>The agent waits for your decision</BoxTitle>
        <ModelLine run={run} />
        <p className="text-[13px] leading-5">It asked for a permission or showed a form. Answer it in the thread.</p>
        <Button variant="primary" onClick={openAgent}>
          <Icon name="MessageSquare" />
          Open thread
        </Button>
      </Box>
    );
  }
  return (
    <Box tone="attention">
      <BoxTitle icon={<Icon name="MessageQuestion" className="text-warning" />} aside={formatWhen(run.updatedAt)}>
        The agent asks
      </BoxTitle>
      <div className="text-[13px] leading-5 text-foreground">
        <Markdown content={run.question ?? ""} className="text-[13px]" />
      </div>
      {run.questionDone ? (
        <div className="rounded-md bg-background/70 px-2.5 py-2 text-xs leading-4 text-muted-foreground">
          <span className="font-medium text-foreground">Already done: </span>
          {run.questionDone}
        </div>
      ) : null}
      {run.askDeadline !== null && run.askDefault ? (
        <div className="flex items-start gap-1.5 text-xs leading-4 text-muted-foreground">
          <Icon name="Clock" className="mt-px" />
          <span>
            No answer by <b className="font-medium text-foreground">{fmtMoment(run.askDeadline)}</b>: the agent goes with “
            {run.askDefault}”.
          </span>
        </div>
      ) : null}
      <AnswerForm task={task} placeholder="Your answer" options={run.options} />
      <div className="flex items-center justify-between">
        <ModelLine run={run} />
        <Button variant="ghost" size="xs" onClick={openAgent}>
          Thread
        </Button>
      </div>
    </Box>
  );
}

function Review({ task, run }: { task: Task; run: Run }) {
  const setStatus = experimental_useRpcMutation({ contract: rpcContract, method: "setStatus" });
  const openAgent = useOpenAgentTab();
  return (
    <Box tone="attention">
      <BoxTitle icon={<Icon name="Eye" className="text-warning" />} aside={formatWhen(run.updatedAt)}>
        Stopped without a result
      </BoxTitle>
      <p className="text-xs text-muted-foreground">
        The agent ended its turn without closing the task or asking you. Its last message:
      </p>
      {run.note ? (
        <div className="rounded-md bg-background/70 px-2.5 py-2 text-[13px] leading-5">{run.note}</div>
      ) : null}
      <AnswerForm task={task} placeholder="What to do next" submitLabel="Continue" />
      <div className="flex items-center gap-2">
        <Button variant="ghost" size="xs" onClick={openAgent}>
          Open thread
        </Button>
        <Button
          variant="ghost"
          size="xs"
          disabled={setStatus.isPending}
          onClick={() => void setStatus.mutate({ id: task.id, status: "done" }).catch(() => undefined)}
        >
          Close the task as is
        </Button>
      </div>
    </Box>
  );
}

function Failed({ task, run }: { task: Task; run: Run }) {
  const openAgent = useOpenAgentTab();
  return (
    <Box tone="attention">
      <BoxTitle icon={<Icon name="AlertCircle" className="text-destructive" />}>The agent thread failed</BoxTitle>
      {run.note ? <p className="text-xs leading-4 text-muted-foreground">{run.note}</p> : null}
      <AnswerForm task={task} placeholder="A message to the agent to go on" submitLabel="Continue" />
      <Button variant="ghost" size="xs" onClick={openAgent}>
        Open thread
      </Button>
    </Box>
  );
}

function Result({ task, run }: { task: Task; run: Run }) {
  const [rework, setRework] = useState(false);
  const openAgent = useOpenAgentTab();
  return (
    <Box tone="success">
      <BoxTitle
        icon={<Icon name="CircleCheck" className="text-success" />}
        aside={run.finishedAt ? `in ${elapsed(run.startedAt, run.finishedAt)}` : undefined}
      >
        Done
      </BoxTitle>
      {run.summary ? (
        <div className="text-[13px] leading-5 text-foreground">
          <Markdown content={run.summary} className="text-[13px]" />
        </div>
      ) : null}
      {run.evidence.length > 0 ? (
        <ul className="space-y-1">
          {run.evidence.map((e, i) => (
            <EvidenceRow key={`${e.label}-${i}`} label={e.label} url={e.url} path={e.path} />
          ))}
        </ul>
      ) : null}
      <div className="flex items-center justify-between gap-2">
        <ModelLine run={run} />
        <span className="flex items-center gap-1">
          <Button variant="ghost" size="xs" onClick={openAgent}>
            Thread
          </Button>
          <Button variant="ghost" size="xs" onClick={() => setRework((v) => !v)}>
            Send back
          </Button>
        </span>
      </div>
      {rework ? (
        <AnswerForm task={task} placeholder="What to change" method="rework" submitLabel="Send back to the agent" />
      ) : null}
    </Box>
  );
}

function EvidenceRow({ label, url, path }: { label: string; url: string | null; path: string | null }) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (timerRef.current !== null) clearTimeout(timerRef.current);
    },
    [],
  );
  const safeUrl = safeHttpUrl(url);
  const fallbackText = path ?? url ?? "";
  return (
    <li className="flex items-center gap-2 rounded-md bg-background/70 px-2.5 py-1.5 text-[13px]">
      <Icon name={safeUrl ? "Link" : "FileText"} className="text-muted-foreground" />
      <span className="shrink-0 text-muted-foreground">{label}</span>
      {safeUrl ? (
        <UrlLink href={safeUrl} className="min-w-0 truncate text-foreground underline-offset-2 hover:underline">
          {safeUrl.replace(/^https?:\/\//, "")}
        </UrlLink>
      ) : (
        <button
          type="button"
          title="Copy the path"
          onClick={() =>
            void experimental_copyToClipboard({ text: fallbackText })
              .then((ok) => {
                setCopied(ok);
                if (timerRef.current !== null) clearTimeout(timerRef.current);
                timerRef.current = setTimeout(() => setCopied(false), 1500);
              })
              .catch(() => undefined)
          }
          className="min-w-0 cursor-pointer truncate text-left font-mono text-xs text-foreground hover:underline"
        >
          {copied ? "Copied" : fallbackText}
        </button>
      )}
    </li>
  );
}

// ---- Agent tab: the live thread ---------------------------------------------------------

export function AgentTab({ subPath }: PluginNavPanelProps) {
  const { id, data } = useTask(subPath);
  const threadId = data?.task.run?.threadId ?? data?.runs.find((r) => r.threadId !== null)?.threadId ?? null;
  if (id === null) return <Empty icon="Bot" text="Pick a task on the board." />;
  if (data === undefined) return null;
  if (threadId === null) {
    return <Empty icon="Bot" text="No agent has worked on this task yet. Hand it to one in the Task tab." />;
  }
  return (
    <div className="flex h-full min-h-0 flex-col">
      <ThreadChat key={threadId} threadId={threadId} variant="compact" />
    </div>
  );
}

// ---- Bits -----------------------------------------------------------------------

function SectionLabel({ children }: { children: ReactNode }) {
  return <h3 className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">{children}</h3>;
}

function Empty({ icon, text }: { icon: string; text: string }) {
  return (
    <div className="flex h-full flex-col items-center justify-center gap-2 p-6 text-center text-[13px] text-muted-foreground">
      <Icon name={icon} className="size-5" />
      <p className="max-w-[260px]">{text}</p>
    </div>
  );
}

function formatWhen(at: string | number): string {
  const d = new Date(at);
  const now = new Date();
  const time = d.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
  if (d.toDateString() === now.toDateString()) return `today ${time}`;
  return `${d.toLocaleDateString("en-US", { month: "short", day: "numeric" })} ${time}`;
}
