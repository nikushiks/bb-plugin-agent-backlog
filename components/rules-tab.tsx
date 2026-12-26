// The Rules tab beside the board: which model takes which task, and the
// autopilot. Models come from bb's own picker, so every connected provider
// and model is there.
import {
  experimental_ProviderModelPicker as ProviderModelPicker,
  experimental_useRpcMutation,
  experimental_useRpcQuery,
  type ExperimentalProviderModelPickerValue,
} from "@get-bb/plugin-sdk/app";
import { useEffect, useMemo, useState } from "react";
import type { ReactNode } from "react";
import { rpcContract, type Board, type RuleSpec } from "../contract";
import { wordIn } from "../lib/logic";
import { useView } from "../lib/view";
import { Button, Icon, Switch, cn } from "./ui";

export const RULES_TAB = {
  id: "rules",
  context: { kind: "nav-panel", panelId: "board" },
  availability: "action",
} as const;

const PRIORITIES = [
  { value: "high", label: "High" },
  { value: "medium", label: "Medium" },
  { value: "low", label: "Low" },
] as const;

export function RulesTab() {
  const view = useView();
  const board = experimental_useRpcQuery({ contract: rpcContract, method: "board", input: { scope: view.scope } });
  if (board.data === undefined) {
    return <div className="p-4 text-[13px] text-muted-foreground">{board.error ? board.error.message : "Loading…"}</div>;
  }
  return (
    <div className="h-full min-h-0 overflow-y-auto">
      <div className="space-y-6 px-4 pb-8 pt-3">
        <AgentSetup board={board.data} />
        <RulesEditor board={board.data} />
        <AutopilotSettings board={board.data} />
      </div>
    </div>
  );
}

// ---- Agent setup ---------------------------------------------------------------

function AgentSetup({ board }: { board: Board }) {
  const save = experimental_useRpcMutation({ contract: rpcContract, method: "setAgentSetup" });
  const s = board.setup;
  const [lang, setLang] = useState(s.agentLanguage);
  useEffect(() => setLang(s.agentLanguage), [s.agentLanguage]);
  return (
    <section className="space-y-3">
      <div>
        <h3 className="text-[13px] font-semibold text-foreground">Agent setup</h3>
        <p className="mt-0.5 text-xs leading-4 text-muted-foreground">
          Where agent threads are created, what permissions they run with, and the language they write on cards.
        </p>
      </div>
      <div
        className={cn(
          "space-y-2 rounded-xl border bg-card px-3 py-2.5",
          s.projectId === null ? "border-warning/60" : "border-border",
        )}
      >
        <Field label="Project">
          <select
            value={s.projectId ?? ""}
            disabled={save.isPending}
            onChange={(e) => {
              if (e.target.value) void save.mutate({ projectId: e.target.value });
            }}
            aria-label="Project for agent threads"
            className="h-7 w-full cursor-pointer rounded-md border border-border bg-background px-2 text-xs text-foreground outline-none focus-visible:ring-1 focus-visible:ring-ring"
          >
            {s.projectId === null ? <option value="">Pick a project…</option> : null}
            {s.projects.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
            {s.projectId !== null && !s.projects.some((p) => p.id === s.projectId) ? (
              <option value={s.projectId}>{s.projectName ?? s.projectId}</option>
            ) : null}
          </select>
        </Field>
        <Field label="Access">
          <select
            value={s.permissionMode}
            disabled={save.isPending}
            onChange={(e) =>
              void save.mutate({ permissionMode: e.target.value as "full" | "auto" | "accept-edits" })
            }
            aria-label="Agent permissions"
            className="h-7 w-full cursor-pointer rounded-md border border-border bg-background px-2 text-xs text-foreground outline-none focus-visible:ring-1 focus-visible:ring-ring"
          >
            <option value="full">Full</option>
            <option value="auto">Auto</option>
            <option value="accept-edits">File edits only</option>
          </select>
        </Field>
        <Field label="Language">
          <input
            value={lang}
            onChange={(e) => setLang(e.target.value)}
            onBlur={() => {
              const trimmed = lang.trim();
              if (trimmed && trimmed !== s.agentLanguage) void save.mutate({ agentLanguage: trimmed });
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter") (e.target as HTMLInputElement).blur();
            }}
            placeholder="English"
            aria-label="Language agents write in"
            className="h-7 w-full rounded-md border border-border bg-background px-2 text-xs text-foreground outline-none placeholder:text-muted-foreground focus-visible:ring-1 focus-visible:ring-ring"
          />
        </Field>
        {save.error ? <p className="text-xs text-destructive">{save.error.message}</p> : null}
      </div>
    </section>
  );
}

// ---- Model rules ---------------------------------------------------------------

function RulesEditor({ board }: { board: Board }) {
  const save = experimental_useRpcMutation({ contract: rpcContract, method: "setRules" });
  const [draft, setDraft] = useState<RuleSpec[]>(board.ruleSpecs);
  const saved = JSON.stringify(board.ruleSpecs);
  const dirty = JSON.stringify(draft) !== saved;
  // Follow saved changes from elsewhere while nothing is edited here.
  useEffect(() => {
    if (!dirty) setDraft(board.ruleSpecs);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [saved]);
  const tagNames = useMemo(() => board.tags.map((t) => t.id), [board.tags]);
  const counts = useMemo(() => countMatches(board, draft), [board, draft]);

  const update = (i: number, patch: Partial<RuleSpec>) =>
    setDraft((rules) => rules.map((r, j) => (j === i ? { ...r, ...patch } : r)));
  const move = (i: number, by: -1 | 1) =>
    setDraft((rules) => {
      const next = [...rules];
      const [rule] = next.splice(i, 1);
      next.splice(i + by, 0, rule!);
      return next;
    });
  const remove = (i: number) => setDraft((rules) => rules.filter((_, j) => j !== i));
  const add = () =>
    setDraft((rules) => {
      const base = rules[rules.length - 1] ?? board.ruleSpecs[0];
      const rule: RuleSpec = {
        key: `rule-${Date.now().toString(36)}`,
        label: "New rule",
        providerId: base?.providerId ?? "claude-code",
        model: base?.model ?? "claude-sonnet-5-5",
        reasoningLevel: base?.reasoningLevel ?? "high",
        when: { priority: [], tags: [], keywords: [] },
      };
      // New rules go above the catch-all so they can match first.
      const catchAll = rules.findIndex((r) => isCatchAll(r));
      const at = catchAll === -1 ? rules.length : catchAll;
      return [...rules.slice(0, at), rule, ...rules.slice(at)];
    });

  return (
    <section className="space-y-3">
      <div>
        <h3 className="text-[13px] font-semibold text-foreground">Model rules</h3>
        <p className="mt-0.5 text-xs leading-4 text-muted-foreground">
          Checked top to bottom; the first rule that matches a task picks its model. A rule with no conditions catches
          everything else. You can still switch the model on a task before it starts.
        </p>
      </div>
      <ol className="space-y-2">
        {draft.map((rule, i) => (
          <RuleRow
            key={rule.key}
            index={i}
            rule={rule}
            total={draft.length}
            matches={counts[i] ?? 0}
            tagNames={tagNames}
            onChange={(patch) => update(i, patch)}
            onMove={(by) => move(i, by)}
            onRemove={() => remove(i)}
          />
        ))}
      </ol>
      <div className="flex items-center gap-2">
        <Button variant="ghost" onClick={add}>
          <Icon name="Plus" />
          Add rule
        </Button>
        <span className="ml-auto flex items-center gap-2">
          {dirty ? (
            <Button variant="ghost" onClick={() => setDraft(board.ruleSpecs)}>
              Discard
            </Button>
          ) : null}
          <Button
            variant="primary"
            disabled={!dirty || save.isPending || draft.length === 0}
            onClick={() => void save.mutate({ rules: draft })}
          >
            {save.isPending ? "Saving…" : dirty ? "Save rules" : "Saved"}
          </Button>
        </span>
      </div>
      {save.error ? <p className="text-xs text-destructive">{save.error.message}</p> : null}
    </section>
  );
}

function isCatchAll(rule: RuleSpec): boolean {
  return !rule.when.priority?.length && !rule.when.tags?.length && !rule.when.keywords?.length;
}

/** How many of the open tasks on the board each draft rule would take. */
function countMatches(board: Board, rules: RuleSpec[]): number[] {
  const counts = rules.map(() => 0);
  for (const task of board.tasks) {
    if (task.lane === "done") continue;
    const text = ` ${task.title} ${task.doneWhen ?? ""} ${task.notes ?? ""} `.toLowerCase();
    const i = rules.findIndex((r) => {
      if (isCatchAll(r)) return true;
      if (task.priority !== null && r.when.priority?.includes(task.priority)) return true;
      if (task.tags.some((t) => r.when.tags?.includes(t.toLowerCase()))) return true;
      return (r.when.keywords ?? []).some((k) => wordIn(text, k));
    });
    if (i !== -1) counts[i]! += 1;
  }
  return counts;
}

function RuleRow({
  index,
  rule,
  total,
  matches,
  tagNames,
  onChange,
  onMove,
  onRemove,
}: {
  index: number;
  rule: RuleSpec;
  total: number;
  matches: number;
  tagNames: string[];
  onChange: (patch: Partial<RuleSpec>) => void;
  onMove: (by: -1 | 1) => void;
  onRemove: () => void;
}) {
  const value: ExperimentalProviderModelPickerValue = {
    providerId: rule.providerId,
    model: rule.model,
    reasoningLevel: (rule.reasoningLevel ?? "high") as ExperimentalProviderModelPickerValue["reasoningLevel"],
  };
  const catchAll = isCatchAll(rule);
  const togglePriority = (p: "high" | "medium" | "low") => {
    const current = rule.when.priority ?? [];
    onChange({
      when: { ...rule.when, priority: current.includes(p) ? current.filter((x) => x !== p) : [...current, p] },
    });
  };
  return (
    <li className="space-y-2.5 rounded-xl border border-border bg-card px-3 py-2.5">
      <div className="flex items-center gap-1.5">
        <span className="w-4 text-xs tabular-nums text-muted-foreground">{index + 1}</span>
        <input
          value={rule.label}
          onChange={(e) => onChange({ label: e.target.value })}
          aria-label="Rule name"
          className="h-7 min-w-0 flex-1 rounded-md border border-transparent bg-transparent px-1.5 text-[13px] font-medium text-foreground outline-none hover:border-border focus-visible:border-border focus-visible:ring-1 focus-visible:ring-ring"
        />
        <span className="shrink-0 text-[11px] tabular-nums text-muted-foreground" title="Open tasks this rule would take now">
          {matches} {matches === 1 ? "task" : "tasks"}
        </span>
        <Button size="icon" variant="ghost" className="size-6" disabled={index === 0} onClick={() => onMove(-1)} aria-label="Move up">
          <Icon name="ArrowUp" />
        </Button>
        <Button size="icon" variant="ghost" className="size-6" disabled={index === total - 1} onClick={() => onMove(1)} aria-label="Move down">
          <Icon name="ArrowDown" />
        </Button>
        <Button size="icon" variant="ghost" className="size-6" disabled={total === 1} onClick={onRemove} aria-label="Delete rule">
          <Icon name="Trash2" />
        </Button>
      </div>
      <ProviderModelPicker
        value={value}
        align="start"
        onChange={(v) => onChange({ providerId: v.providerId, model: v.model, reasoningLevel: v.reasoningLevel ?? null })}
      />
      <div className="space-y-1.5">
        <Field label="Priority">
          <div className="flex gap-1">
            {PRIORITIES.map((p) => {
              const on = rule.when.priority?.includes(p.value) ?? false;
              return (
                <button
                  key={p.value}
                  type="button"
                  aria-pressed={on}
                  onClick={() => togglePriority(p.value)}
                  className={cn(
                    "h-6 cursor-pointer rounded-md border px-2 text-xs transition-colors",
                    on ? "border-foreground/30 bg-state-active text-foreground" : "border-border text-muted-foreground hover:bg-state-hover",
                  )}
                >
                  {p.label}
                </button>
              );
            })}
          </div>
        </Field>
        <Field label="Tags">
          <ListInput
            value={rule.when.tags ?? []}
            onChange={(tags) => onChange({ when: { ...rule.when, tags } })}
            placeholder="any tag"
            list={tagNames}
          />
        </Field>
        <Field label="Words">
          <ListInput
            value={rule.when.keywords ?? []}
            onChange={(keywords) => onChange({ when: { ...rule.when, keywords } })}
            placeholder="any words"
          />
        </Field>
        <p className="pl-[68px] text-[11px] leading-4 text-muted-foreground">
          {catchAll ? "No conditions: takes every task the rules above leave." : "Matches if any of these fits."}
        </p>
      </div>
    </li>
  );
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex items-center gap-2">
      <span className="w-[60px] shrink-0 text-xs text-muted-foreground">{label}</span>
      <div className="min-w-0 flex-1">{children}</div>
    </div>
  );
}

/** A comma-separated list edited as text; saved trimmed and lower-case. */
function ListInput({
  value,
  onChange,
  placeholder,
  list,
}: {
  value: string[];
  onChange: (value: string[]) => void;
  placeholder: string;
  list?: string[];
}) {
  const [text, setText] = useState(value.join(", "));
  const joined = value.join(", ");
  useEffect(() => {
    setText((current) => (split(current).join(", ") === joined ? current : joined));
  }, [joined]);
  const id = useMemo(() => (list ? `tags-${Math.random().toString(36).slice(2)}` : undefined), [list]);
  return (
    <>
      <input
        value={text}
        list={id}
        onChange={(e) => {
          setText(e.target.value);
          onChange(split(e.target.value));
        }}
        placeholder={placeholder}
        className="h-7 w-full rounded-md border border-border bg-background px-2 text-xs text-foreground outline-none placeholder:italic placeholder:text-muted-foreground/60 focus-visible:ring-1 focus-visible:ring-ring"
      />
      {list && id ? (
        <datalist id={id}>
          {list.map((t) => (
            <option key={t} value={t} />
          ))}
        </datalist>
      ) : null}
    </>
  );
}

function split(text: string): string[] {
  return text
    .split(",")
    .map((x) => x.trim().toLowerCase())
    .filter(Boolean);
}

// ---- Autopilot ---------------------------------------------------------------

function AutopilotSettings({ board }: { board: Board }) {
  const set = experimental_useRpcMutation({ contract: rpcContract, method: "setAutopilot" });
  const a = board.autopilot;
  const [tags, setTags] = useState(a.tags);
  useEffect(() => setTags(a.tags), [a.tags]);
  return (
    <section className="space-y-3">
      <div className="flex items-start gap-3">
        <div className="min-w-0 flex-1">
          <h3 className="text-[13px] font-semibold text-foreground">Autopilot</h3>
          <p className="mt-0.5 text-xs leading-4 text-muted-foreground">
            Every 5 minutes it hands your next queued task to an agent: only your To do tasks with “Done when” filled in,
            high priority and nearest due date first. A task an agent took in the last day is skipped.
          </p>
        </div>
        <Switch label="Autopilot" checked={a.enabled} disabled={set.isPending} onChange={(enabled) => void set.mutate({ enabled })} />
      </div>
      <div className="space-y-1.5 rounded-xl border border-border bg-card px-3 py-2.5">
        <Stepper
          label="Agents at once"
          value={a.maxAgents}
          min={1}
          max={6}
          onChange={(maxAgents) => void set.mutate({ maxAgents })}
          note={`${a.running} running now`}
        />
        <Stepper
          label="Starts a day"
          value={a.dailyLimit}
          min={1}
          max={50}
          onChange={(dailyLimit) => void set.mutate({ dailyLimit })}
          note={`${a.startedToday} today`}
        />
        <Field label="Only tags">
          <input
            value={tags}
            onChange={(e) => setTags(e.target.value)}
            onBlur={() => tags !== a.tags && void set.mutate({ tags })}
            onKeyDown={(e) => {
              if (e.key === "Enter") (e.target as HTMLInputElement).blur();
            }}
            placeholder="empty = all tags"
            className="h-7 w-full rounded-md border border-border bg-background px-2 text-xs text-foreground outline-none placeholder:text-muted-foreground focus-visible:ring-1 focus-visible:ring-ring"
          />
        </Field>
        <div className="flex items-center gap-2 pt-1 text-xs">
          <span className="w-[60px] shrink-0 text-muted-foreground">Next up</span>
          <span className="min-w-0 truncate text-foreground">
            {a.nextCandidate ? `#${a.nextCandidate.id} ${a.nextCandidate.title}` : "nothing eligible"}
          </span>
        </div>
      </div>
      <p className="text-[11px] leading-4 text-muted-foreground">
        Sends, spending and purchases still come to you for a yes, whatever starts the agent.
      </p>
    </section>
  );
}

function Stepper({
  label,
  value,
  min,
  max,
  onChange,
  note,
}: {
  label: string;
  value: number;
  min: number;
  max: number;
  onChange: (value: number) => void;
  note: string;
}) {
  return (
    <div className="flex items-center gap-2">
      <span className="w-[100px] shrink-0 text-xs text-muted-foreground">{label}</span>
      <div className="inline-flex h-7 items-center rounded-md border border-border">
        <button
          type="button"
          aria-label={`Fewer: ${label}`}
          disabled={value <= min}
          onClick={() => onChange(value - 1)}
          className="h-full cursor-pointer px-2 text-muted-foreground hover:text-foreground disabled:opacity-40"
        >
          −
        </button>
        <span className="w-6 text-center text-xs tabular-nums">{value}</span>
        <button
          type="button"
          aria-label={`More: ${label}`}
          disabled={value >= max}
          onClick={() => onChange(value + 1)}
          className="h-full cursor-pointer px-2 text-muted-foreground hover:text-foreground disabled:opacity-40"
        >
          +
        </button>
      </div>
      <span className="text-[11px] text-muted-foreground">{note}</span>
    </div>
  );
}
