# agent-delegate-mcp

An MCP server that lets any MCP client hand coding tasks to
[Antigravity](https://antigravity.google) (`agy`) or [opencode](https://opencode.ai).

## Before you install

You need Node 20 or newer, and at least one of these installed and signed in:

- Antigravity CLI (`agy`)
- opencode 2 (`npm install -g @opencode/cli`)

Each person uses their own accounts and quota. Nothing is shared.

Tested on Windows 11 with agy 1.6.2 and opencode 2.0.20. It also runs on Linux (agy 1.6.7, opencode 2.7.0). Mac is untested.

## Install

```powershell
npm install -g github:Sachitt-AV-08/agent-delegate-mcp
```

Claude Code:

```powershell
claude mcp add --scope user delegate -- agent-delegate-mcp
```

Claude Desktop, Cursor and other clients that use a JSON config:

```json
{
  "mcpServers": {
    "delegate": { "command": "node", "args": ["/absolute/path/to/mcp.mjs"] }
  }
}
```

For that form, clone this repository and run `npm install` in it first.

## Tools

| Tool | What it does |
|---|---|
| `delegate_start` | Start a task: `tool`, `dir`, `task`, optional `session`, `model`, `fallback`, `review`, `verify`, `isolate`, `timeout_sec`, `idle_sec`, `auto`. Returns a `job_id` |
| `delegate_result` | Wait up to 55 seconds for that job. Call again while it is `running` |
| `delegate_cancel` | Stop a job |
| `delegate_tools` | Show which agents are installed |

A finished job has a `status`, the agent's `reply`, a `sessionId` for follow-ups,
the files `changed`, and any `denied` permissions. A job can be `done` and still have
refused something along the way, so look at `denied` too.

| `status` | Meaning |
|---|---|
| `done` | finished, and the `verify` command passed if you gave one |
| `verify_failed` | the agent finished but your `verify` command failed |
| `quota` | the model is out of quota or rate limited |
| `blocked` | a permission was refused, and the agent did not finish or changed nothing |
| `stalled` | the agent said nothing for `idle_sec` (default 300) and was stopped; files may be half edited |
| `timeout` | stopped at the time limit; files may be half edited |
| `cancelled` | stopped on request; files may be half edited |
| `failed` | see `error` |

## Several tasks at once

Set `isolate` to give a task its own git worktree and `delegate/<id>` branch, so
agy and opencode can work on one project at the same time:

1. Start one job per task, each with `isolate: true`.
2. Wait for each. A job that changed files returns `isolated.branch`,
   `isolated.worktree`, a `merge` command and a `cleanup` command.
3. Read each diff, then merge. Tasks that touch the same lines will conflict.

The project needs at least one commit. Agents start from the last commit, so they
do not see uncommitted work, and a new worktree has no `node_modules` or other
ignored files, so a `verify` command may need to install them first. Worktrees are
kept in `~/.agent-delegate/worktrees` until you clean them up.

## Checking, reviewing and fallback

- **`verify`** runs a command such as `npm test` after the agent finishes and
  reports its exit code and output. Over MCP it is off unless the server has
  `DELEGATE_ALLOW_VERIFY=1`, because it runs a shell command without your client's
  own permission prompt. An agent that edits tests or `package.json` can change
  what the command does, so still read `changed`.
- **`review`** uses the agent's plan mode and tells it to only read. If any file
  changes anyway, the run is `failed`.
- **`fallback`** lists models to try in order when one is out of quota, signed
  out or stuck. It only retries while no file has changed. `agy` quota detection reads its
  log, and has been tested with a simulated log line, not a really exhausted quota.
- Replies over 20,000 characters are cut and marked `truncated`.

Without `verify`, `done` does not mean the code is right: check it.

Without `isolate`, one job at a time per folder. Jobs are forgotten when the server restarts.
`changed` compares what the files hold before and after (files over 5 MB: their time and size), so edits you make meanwhile appear
in it too. It skips `.git`, `node_modules`, `dist`, `build` and similar folders.

## Safety

The other agent changes files on your machine. Commit first, so you can review or undo.

- **agy** may edit files. It refuses shell commands unless you allow them in its
  `settings.json` (`permissions.allow`).
- **opencode** follows your own opencode configuration, which may let it run
  commands. This server does not restrict it.
- **Auto-approve** is off. A client cannot turn it on unless you start the server
  with `DELEGATE_ALLOW_AUTO=1`.
- Your code is sent to whichever model provider the agent uses. Some free models
  keep or train on it.

## Settings

| Variable | Use |
|---|---|
| `DELEGATE_AGY_BIN`, `DELEGATE_OPENCODE_BIN` | full path, if a tool is not found |
| `DELEGATE_ALLOW_AUTO` | set to `1` to permit `auto` |
| `DELEGATE_ALLOW_VERIFY` | set to `1` to permit `verify` over MCP |

## Command line

The same thing without MCP:

```powershell
agent-delegate agy --dir C:\code\myproject "Fix the failing test in median.mjs"
```

`agent-delegate --help` lists the options, including `--verify`, `--review`, `--fallback`, `--idle` and `--isolate`.

## Credits

The ideas of checking results and of switching models when quota runs out were
prompted by [agent-relay](https://github.com/akashpandey/agent-relay) and
[agy-bridge](https://github.com/sshahzaiib/agy-bridge). No code was copied.

## Development

```powershell
npm install
```

```powershell
npm test
```

The tests use `test/fake-agent.mjs`, so they spend no quota.
