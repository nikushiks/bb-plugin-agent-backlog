# Agent Backlog

A five-lane kanban board in BB's sidebar where agents pick up tasks in their own threads, report progress on each card, pause in **Needs you** when they require your input or review, and close tasks with a summary and evidence.

## Features

- **Five lanes:** Queue, In progress, Needs you, Waiting on others, and Done (last 7 days), with a sidebar badge showing how many tasks need your attention.
- **Side panel tabs:** **Task** (done-when criteria, agent state and quick reply, details, activity, inline edit/delete), **Agent** (live embedded thread chat), and **Rules** (project and permission setup, model routing rules, autopilot).
- **Agent turn tools & CLI:** `backlog_note`, `backlog_ask` (with up to 4 quick options and optional deadline + default answer), `backlog_ask_agent` (spawns a helper thread and relays its answer back), `backlog_wait` (on another task, ISO timestamp, or external event), `backlog_hand_off`, and `backlog_done` (requires evidence; optional `check=true` review gate). Available both as native tools and as `bb agent-backlog <cmd>`.
- **Model routing rules:** Ordered priority, tag, and keyword rules configurable right in the **Rules** tab with BB's native model picker across all connected providers.
- **Autopilot (off by default):** Every 5 minutes starts the next queued task that has **Done when** filled in, up to configurable concurrency (`maxAgents`) and daily (`dailyLimit`) caps.
- **Local or external HTTP source:** Works out of the box with the plugin's own SQLite database (`source = "local"`), or connects to any compatible HTTP Backlog API (`source = "http"`).

## Setup

1. Open **Agent Backlog** in BB's sidebar and open the **Rules** tab.
2. Pick the **Project** where agent threads should run, choose the permission mode (`Full`, `Auto`, or `File edits only`), and set the language agents write on cards.
3. Click **New task** to add tasks locally, or switch **Where tasks live** in plugin settings to **A Backlog API**.

## Optional HTTP Backlog API

Set `source` to `http` in BB's plugin settings (or via `bb plugin config agent-backlog set ...`). Supply `apiUrl` + `apiKey` (stored as a BB secret), or point `envFile` to a local dotenv file with `envUrlVar` / `envKeyVar`. Optionally set `apiPath` (path prefix) and `taskUrl` (external link template with `{id}`).

Expected endpoints under `{apiUrl}{apiPath}` (Bearer auth):

- `GET /` → `{ me: { email, name }, people: [{ email, name }], tags: [{ id, name, color? }] }`
- `GET /tasks?scope=all&status=todo|doing|waiting|done&done_days=7` → `{ tasks: [...] }`
- `GET /tasks/:id` → `{ task, events }`
- `POST /tasks`, `PATCH /tasks/:id`, `DELETE /tasks/:id`
- `POST /tasks/:id/comments` with `{ text }`

## Development

```sh
npm install
npx tsc --noEmit
bb plugin build .
bb plugin install "$PWD" --yes
```

## License

MIT
