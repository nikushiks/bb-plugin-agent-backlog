// The first message an agent gets for a backlog task, and the rules its
// tools add to the thread instructions.
import type { SourceEvent, SourceTask } from "./source";
import { formatDay } from "./logic";

export const TOOL_RULES = `You work on a task from the user's backlog. Its card on the bb «Agent Backlog» board shows the user what you are doing. End every turn with one of the backlog_* tools:
- backlog_note: one short line about what you are doing now. Does not end the turn. Once or twice per task.
- backlog_ask: you cannot go on without the user. One question, what is already done, up to 4 answer options; optionally a deadline (ISO 8601) and a default answer if they do not reply in time. Anything that needs the user's yes (messages or emails to people, spending money or credits, purchases, launching campaigns, actions in other people's accounts) goes here with the exact text or amount.
- backlog_ask_agent: you need a second opinion, a review or a piece of research from another agent (opus, sonnet, haiku, sol). It answers in its own thread; the answer comes back here.
- backlog_wait: you wait for another backlog task (on=task), a moment (on=time, until) or an outside event (on=event: who has to do what; until = when to check). The thread wakes up by itself.
- backlog_hand_off: another agent fits the rest of the work better. Hand over with a short summary and stop.
- backlog_done: the «Done when» condition is met. A 2–4 sentence summary and at least one piece of evidence: a file path, a URL or a record id. check=true when the user should look before the task closes (texts for people, decisions, changes to shared data); otherwise the task closes at once.
After ask, ask_agent, wait and hand_off end your turn: the answer or the wake-up arrives as a message in this thread. Do not change the task's status in the backlog yourself: the tools do it.`;

const PRIORITY: Record<string, string> = { high: "high", medium: "medium", low: "low" };

export function buildPrompt(
  task: SourceTask,
  events: SourceEvent[],
  owner: string | null,
  extra: string | null,
  language: string,
): string {
  const lines: string[] = [];
  lines.push(`Backlog task #${task.id}: ${task.title}`);
  lines.push("");
  const facts = [
    owner ? `Owner: ${owner}` : null,
    task.due ? `Due: ${formatDay(task.due)} (${task.due})` : null,
    task.priority ? `Priority: ${PRIORITY[task.priority] ?? task.priority}` : null,
    task.tags && task.tags.length > 0 ? `Tags: ${task.tags.join(", ")}` : null,
    task.origin ? `Source: ${task.origin}${task.origin_date ? ` · ${task.origin_date}` : ""}` : null,
  ].filter((x): x is string => x !== null);
  lines.push(...facts);
  lines.push("");
  lines.push(
    `Done when: ${task.done_when?.trim() || "not set. First work out a clear result and confirm it with backlog_ask if it is not obvious."}`,
  );
  if (task.notes?.trim()) lines.push("", "Notes:", task.notes.trim());
  const links = (task.links ?? []).filter((l) => typeof l.url === "string");
  if (links.length > 0) lines.push("", "Links:", ...links.map((l) => `- ${l.label ? `${l.label}: ` : ""}${l.url}`));
  const comments = events.filter((e) => e.kind === "comment" && e.text).slice(-6);
  if (comments.length > 0) {
    lines.push(
      "",
      "Latest comments:",
      ...comments.map((e) => `- ${e.at.slice(0, 10)} ${e.actor_email ?? ""}: ${oneLine(e.text ?? "", 600)}`),
    );
  }
  if (extra?.trim()) lines.push("", "The user's instructions for this run:", extra.trim());
  lines.push(
    "",
    "How to work:",
    "1. Get the task to the result in «Done when». Settle small questions yourself, by the project's rules.",
    "2. Done: backlog_done with a summary and evidence (check=true if the user should look before it closes).",
    "3. Need the user: backlog_ask. Need another agent: backlog_ask_agent. Waiting for a task, a time or an event: backlog_wait. Then end your turn.",
    "4. If the backlog_* tools are missing, the commands `bb agent-backlog note|ask|ask-agent|wait|hand-off|done --help` do the same.",
    `Write everything the user reads on the card (notes, questions, summaries) in ${language}.`,
  );
  return lines.join("\n");
}

export function oneLine(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}
