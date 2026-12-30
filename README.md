# agent-delegate-mcp

An MCP server that lets any MCP client hand coding tasks to
[Antigravity](https://antigravity.google) (`agy`) or [opencode](https://opencode.ai).

## Before you install

You need Node 20 or newer, and at least one of these installed and signed in:

- Antigravity CLI (`agy`)
- opencode 2 (`npm install -g @opencode/cli`)

Each person uses their own accounts and quota. Nothing is shared.

Tested on Windows 11 with agy 1.6.2 and opencode 2.0.20. Mac and Linux are untested.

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
| `delegate_start` | Start a task: `tool`, `dir`, `task`, optional `session`, `model`, `timeout_sec`, `auto`. Returns a `job_id` |
| `delegate_result` | Wait up to 55 seconds for that job. Call again while it is `running` |
| `delegate_cancel` | Stop a job |
| `delegate_tools` | Show which agents are installed |

A finished job has a `status`, the agent's `reply`, a `sessionId` for follow-ups,
the files `changed`, and any `denied` permissions.

| `status` | Meaning |
|---|---|
| `done` | finished. This does not mean the code is right: check it |
| `blocked` | a needed permission was refused |
| `timeout` | stopped at the time limit; files may be half edited |
| `cancelled` | stopped on request; files may be half edited |
| `failed` | see `error` |

One job at a time per folder. Jobs are forgotten when the server restarts.
`changed` compares the folder before and after, so edits you make meanwhile appear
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

## Command line

The same thing without MCP:

```powershell
agent-delegate agy --dir C:\code\myproject "Fix the failing test in median.mjs"
```

`agent-delegate --help` lists the options.

## Development

```powershell
npm install
```

```powershell
npm test
```

The tests use `test/fake-agent.mjs`, so they spend no quota.
