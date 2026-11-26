// The RPC contract shared by the server and the board. Plain schemas only:
// both bundles import this file, so it must not import server code.
import type { PluginRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

export const LANES = ["queue", "work", "me", "others", "done"] as const;
export const laneSchema = z.enum(LANES);
export type Lane = z.infer<typeof laneSchema>;

export const hubStatusSchema = z.enum(["todo", "doing", "waiting", "done"]);
export type HubStatus = z.infer<typeof hubStatusSchema>;

export const runStateSchema = z.enum([
  "running", // the agent's thread is working
  "asking_agent", // the agent asked another agent and waits for its answer
  "waiting", // the agent waits for another task, a moment or an outside event
  "needs_you", // the agent asked the user a question or waits for a permission
  "check", // the agent finished and asked the user to check before closing
  "review", // the agent ended a turn without a result or a question
  "done", // closed with a summary and evidence
  "failed", // the thread failed
  "handed_off", // the agent passed the task to another agent
  "stopped", // stopped by the user, or its thread was archived
]);
export type RunState = z.infer<typeof runStateSchema>;

export const evidenceSchema = z.object({
  label: z.string(),
  url: z.string().nullable(),
  path: z.string().nullable(),
});
export type Evidence = z.infer<typeof evidenceSchema>;

export const waitSchema = z.object({
  on: z.enum(["task", "time", "event"]),
  taskId: z.number().nullable(),
  taskTitle: z.string().nullable(),
  until: z.number().nullable(),
  event: z.string().nullable(),
  why: z.string(),
});
export type Wait = z.infer<typeof waitSchema>;

export const modelChoiceSchema = z.object({
  key: z.string(),
  label: z.string(),
  providerId: z.string(),
  model: z.string(),
  reasoningLevel: z.string().nullable(),
  modelLabel: z.string(),
  why: z.string(),
});
export type ModelChoice = z.infer<typeof modelChoiceSchema>;

export const ruleSpecSchema = z.object({
  key: z.string().min(1).max(40),
  label: z.string().min(1).max(60),
  providerId: z.string().min(1),
  model: z.string().min(1),
  reasoningLevel: z.string().nullable(),
  when: z.object({
    priority: z.array(z.enum(["high", "medium", "low"])).optional(),
    tags: z.array(z.string().min(1).max(40)).optional(),
    keywords: z.array(z.string().min(1).max(40)).optional(),
  }),
});
export type RuleSpec = z.infer<typeof ruleSpecSchema>;

export const runSchema = z.object({
  id: z.number(),
  taskId: z.number(),
  threadId: z.string().nullable(),
  state: runStateSchema,
  providerId: z.string(),
  model: z.string(),
  reasoningLevel: z.string().nullable(),
  modelLabel: z.string(),
  why: z.string(),
  source: z.enum(["manual", "autopilot"]),
  question: z.string().nullable(),
  questionDone: z.string().nullable(),
  /** The agent waits on a permission or a form inside its thread, not on a typed answer. */
  interaction: z.boolean(),
  /** For a question: when it times out and what the agent does then. */
  askDeadline: z.number().nullable(),
  askDefault: z.string().nullable(),
  /** What a waiting run waits for. */
  wait: waitSchema.nullable(),
  /** The agent asked for help: the helper's thread and model. */
  helperThreadId: z.string().nullable(),
  helperLabel: z.string().nullable(),
  options: z.array(z.string()),
  note: z.string().nullable(),
  summary: z.string().nullable(),
  evidence: z.array(evidenceSchema),
  startedAt: z.number(),
  updatedAt: z.number(),
  finishedAt: z.number().nullable(),
  seen: z.boolean(),
  /** The backlog source the run's task belongs to. */
  src: z.string(),
});
export type Run = z.infer<typeof runSchema>;

export const linkSchema = z.object({
  url: z.string(),
  label: z.string().nullable(),
});

export const taskSchema = z.object({
  id: z.number(),
  title: z.string(),
  status: hubStatusSchema,
  lane: laneSchema,
  ownerEmail: z.string().nullable(),
  ownerName: z.string().nullable(),
  mine: z.boolean(),
  due: z.string().nullable(),
  overdue: z.boolean(),
  priority: z.enum(["high", "medium", "low"]).nullable(),
  tags: z.array(z.string()),
  origin: z.string().nullable(),
  originDate: z.string().nullable(),
  doneWhen: z.string().nullable(),
  notes: z.string().nullable(),
  links: z.array(linkSchema),
  commentCount: z.number(),
  rank: z.number().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
  doneAt: z.string().nullable(),
  run: runSchema.nullable(),
  suggestion: modelChoiceSchema,
});
export type Task = z.infer<typeof taskSchema>;

export const tagSchema = z.object({
  id: z.string(),
  name: z.string(),
  color: z.string().nullable(),
});

export const autopilotSchema = z.object({
  enabled: z.boolean(),
  tags: z.string(),
  maxAgents: z.number(),
  dailyLimit: z.number(),
  running: z.number(),
  startedToday: z.number(),
  nextCandidate: z
    .object({ id: z.number(), title: z.string() })
    .nullable(),
});

export const sourceInfoSchema = z.object({
  kind: z.enum(["local", "http"]),
  /** «Open in source» link for a task, with {id}; null hides the link. */
  taskUrl: z.string().nullable(),
});
export type SourceInfo = z.infer<typeof sourceInfoSchema>;

export const boardSchema = z.object({
  me: z.object({ email: z.string(), name: z.string() }).nullable(),
  tasks: z.array(taskSchema),
  tags: z.array(tagSchema),
  autopilot: autopilotSchema,
  rules: z.array(modelChoiceSchema),
  ruleSpecs: z.array(ruleSpecSchema),
  source: sourceInfoSchema,
  setup: z.object({
    projectId: z.string().nullable(),
    projectName: z.string().nullable(),
    projects: z.array(z.object({ id: z.string(), name: z.string() })),
    permissionMode: z.enum(["full", "auto", "accept-edits"]),
    agentLanguage: z.string(),
  }),
  fetchedAt: z.number(),
  error: z.string().nullable(),
});
export type Board = z.infer<typeof boardSchema>;

export const eventSchema = z.object({
  id: z.number(),
  kind: z.string(),
  actor: z.string().nullable(),
  via: z.string().nullable(),
  text: z.string().nullable(),
  at: z.string(),
});
export type HubEvent = z.infer<typeof eventSchema>;

const idInput = z.object({ id: z.number().int().positive() }).strict();
const ok = z.object({ ok: z.literal(true) });
const scopeSchema = z.enum(["mine", "all"]);

export const rpcContract = {
  board: {
    input: z.object({ scope: scopeSchema }).strict(),
    output: boardSchema,
    tags: () => ["board"],
  },
  summary: {
    input: z.null(),
    output: z.object({ needsMe: z.number(), running: z.number() }),
    tags: () => ["board"],
  },
  task: {
    input: idInput,
    output: z.object({
      task: taskSchema,
      events: z.array(eventSchema),
      runs: z.array(runSchema),
      source: sourceInfoSchema,
    }),
    tags: ({ id }: { id: number }) => [`task:${id}`, "board"],
  },
  start: {
    input: z
      .object({
        id: z.number().int().positive(),
        providerId: z.string().min(1).optional(),
        model: z.string().min(1).optional(),
        reasoningLevel: z.string().min(1).nullable().optional(),
        extra: z.string().max(4000).optional(),
      })
      .strict(),
    output: z.object({ threadId: z.string() }),
  },
  answer: {
    input: z
      .object({ id: z.number().int().positive(), text: z.string().min(1).max(8000) })
      .strict(),
    output: ok,
  },
  rework: {
    input: z
      .object({ id: z.number().int().positive(), text: z.string().min(1).max(8000) })
      .strict(),
    output: ok,
  },
  stop: { input: idInput, output: ok },
  accept: { input: idInput, output: ok },
  wake: {
    input: z
      .object({ id: z.number().int().positive(), text: z.string().max(4000).optional() })
      .strict(),
    output: ok,
  },
  markSeen: { input: idInput, output: ok },
  setStatus: {
    input: z
      .object({ id: z.number().int().positive(), status: hubStatusSchema })
      .strict(),
    output: ok,
  },
  comment: {
    input: z
      .object({ id: z.number().int().positive(), text: z.string().min(1).max(8000) })
      .strict(),
    output: ok,
  },
  setRules: {
    input: z.object({ rules: z.array(ruleSpecSchema).min(1).max(12) }).strict(),
    output: ok,
  },
  setAutopilot: {
    input: z
      .object({
        enabled: z.boolean().optional(),
        maxAgents: z.number().int().min(1).max(6).optional(),
        dailyLimit: z.number().int().min(1).max(50).optional(),
        tags: z.string().max(400).optional(),
      })
      .strict(),
    output: ok,
  },
  refresh: { input: z.null(), output: ok },
  createTask: {
    input: z
      .object({
        title: z.string().min(1).max(300),
        doneWhen: z.string().max(4000).optional(),
        notes: z.string().max(20000).optional(),
        priority: z.enum(["high", "medium", "low"]).nullable().optional(),
        due: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
        tags: z.array(z.string().min(1).max(40)).max(10).optional(),
      })
      .strict(),
    output: z.object({ id: z.number() }),
  },
  updateTask: {
    input: z
      .object({
        id: z.number().int().positive(),
        title: z.string().min(1).max(300).optional(),
        doneWhen: z.string().max(4000).nullable().optional(),
        notes: z.string().max(20000).nullable().optional(),
        priority: z.enum(["high", "medium", "low"]).nullable().optional(),
        due: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
        tags: z.array(z.string().min(1).max(40)).max(10).optional(),
      })
      .strict(),
    output: ok,
  },
  deleteTask: { input: idInput, output: ok },
  setAgentSetup: {
    input: z
      .object({
        projectId: z.string().min(1).optional(),
        permissionMode: z.enum(["full", "auto", "accept-edits"]).optional(),
        agentLanguage: z.string().min(1).max(40).optional(),
      })
      .strict(),
    output: ok,
  },
} satisfies PluginRpcContract;

export type RpcContract = typeof rpcContract;
