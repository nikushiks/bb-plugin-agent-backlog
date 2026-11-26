---
name: agent-backlog
description: "How an agent working on a task from the BB Agent Backlog board reports progress, asks the user, calls another agent, waits, hands off, and closes the task with evidence via the backlog_* tools or `bb agent-backlog`."
---

# Agent Backlog

Tasks from the **Agent Backlog** board run in their own BB threads (section `Backlog`), carrying the task id in plugin metadata. The card on the board reflects the agent's current state across five lanes: Queue, In progress, Needs you, Waiting on others, and Done.

## In a task thread

Use the native `backlog_*` tools when available, or the matching `bb agent-backlog` CLI commands:

| Need | Tool | CLI command |
|---|---|---|
| One status line on the card (keep working) | `backlog_note` | `bb agent-backlog note "<text>"` |
| Ask the user and pause | `backlog_ask` | `bb agent-backlog ask "<question>" --done "<what is done>" --option "<answer>"` |
| Ask another agent for help and pause | `backlog_ask_agent` | `bb agent-backlog ask-agent "<question>" --agent sonnet --context "<context>"` |
| Wait on a task, timestamp, or event | `backlog_wait` | `bb agent-backlog wait "<why>" --on task\|time\|event ...` |
| Hand the whole task to another agent | `backlog_hand_off` | `bb agent-backlog hand-off "<summary>" --agent opus --why "<reason>"` |
| Finish with summary and evidence | `backlog_done` | `bb agent-backlog done "<summary>" --evidence "label=path-or-url"` |

## Rules

- End every turn with one of `backlog_ask`, `backlog_ask_agent`, `backlog_wait`, `backlog_hand_off`, or `backlog_done`.
- `backlog_done` requires at least one evidence item (a file path, URL, or record id). Pass `check=true` (`--check`) when the user should review before the task closes.
- Anything that requires the user's explicit approval (external messages, spending money or credits, purchases, destructive changes) goes through `backlog_ask` with the exact details.
- Optional `--deadline <ISO-8601>` on `backlog_ask` requires `--default "<answer>"`; if the user does not reply in time, the board automatically resumes the thread with the default answer.
- Do not change the task status directly in the backing store: the tools update both the board and the task status.

Outside a task thread, pass `--task <number>`. Run `bb agent-backlog status` to list tasks with an active agent run.
