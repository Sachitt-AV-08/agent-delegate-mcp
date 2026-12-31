#!/usr/bin/env node
// MCP server: lets any MCP client hand coding tasks to agy or opencode.
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { McpServer } from '@modelcontextprotocol/server'
import { serveStdio } from '@modelcontextprotocol/server/stdio'
import { z } from 'zod'
import { findBin, run } from './delegate.mjs'

const jobs = new Map()
// Most MCP clients give up on a tool call after about a minute, so no call waits longer.
const MAX_WAIT = 55

const reply = (data) => ({ content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] })

const within = (a, b) => {
  const rel = path.relative(a, b)
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

function job(id) {
  const found = jobs.get(id)
  if (!found) throw new Error(`unknown job: ${id} (jobs are forgotten when this server restarts)`)
  return found
}

const view = (j) => j.result
  ? { job_id: j.id, ...j.result }
  : { job_id: j.id, status: 'running', tool: j.tool, dir: j.dir, runningSec: Math.round((Date.now() - j.started) / 1000), progress: j.progress }

async function settle(j, seconds) {
  let timer
  await Promise.race([j.done, new Promise((resolve) => { timer = setTimeout(resolve, seconds * 1000) })])
  clearTimeout(timer)
  return view(j)
}

function start({ tool, dir, task, session, model, fallback, review, verify, isolate, timeout_sec, idle_sec, auto }) {
  // A shell command from the client would slip past the client's own permission prompts.
  if (verify && process.env.DELEGATE_ALLOW_VERIFY !== '1') {
    throw new Error('verify is off. Only the owner of this machine can enable it, by setting DELEGATE_ALLOW_VERIFY=1 in the server config. Run the check yourself instead.')
  }
  if (auto && process.env.DELEGATE_ALLOW_AUTO !== '1') {
    throw new Error('auto-approve is off. Only the owner of this machine can enable it, by setting DELEGATE_ALLOW_AUTO=1 in the server config.')
  }
  if (!path.isAbsolute(dir)) throw new Error('dir must be an absolute path')
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) throw new Error(`folder not found: ${dir}`)
  if (!findBin(tool)) throw new Error(`${tool} not found: install it or set DELEGATE_${tool.toUpperCase()}_BIN to its path`)
  // Two agents in one folder overwrite each other and confuse the list of changed files.
  // An isolated job works in its own checkout, so it neither blocks a folder nor is blocked.
  const busy = !isolate && [...jobs.values()].find((j) => !j.result && !j.isolate && (within(j.dir, dir) || within(dir, j.dir)))
  if (busy) throw new Error(`job ${busy.id} is already running in ${busy.dir}: wait for it, cancel it, or set isolate to run alongside it`)

  const j = { id: randomUUID().slice(0, 8), isolate, tool, dir: path.resolve(dir), started: Date.now(), progress: [], stop: new AbortController() }
  j.done = run({
    tool, dir, task, session, model, fallback, review, verify, isolate, auto, timeoutSec: timeout_sec, idleSec: idle_sec, signal: j.stop.signal,
    onProgress: (line) => { j.progress = [...j.progress, line].slice(-10) },
  }).then(
    (result) => { j.result = result },
    (e) => { j.result = { status: 'failed', tool, error: e.message } },
  )
  jobs.set(j.id, j)
  return view(j)
}

function createServer() {
  const server = new McpServer({ name: 'agent-delegate', version: '0.3.0' })

  server.registerTool('delegate_start', {
    description: 'Start a coding task with Antigravity (agy) or opencode in a project folder. Returns a job_id at once; get the outcome with delegate_result. The other agent edits files on disk, so review the diff and run the tests yourself afterwards. It starts with no knowledge of this conversation: put everything it needs in the task. agy refuses shell commands unless the user allowed them, so do not ask it to run tests. opencode follows the user\'s own permission config and may run commands.',
    inputSchema: z.object({
      tool: z.enum(['agy', 'opencode']),
      dir: z.string().describe('Absolute path of the project folder'),
      task: z.string().describe('Full instructions for the other agent'),
      session: z.string().optional().describe('sessionId from an earlier result, to continue it'),
      model: z.string().optional().describe('Model id. Omit for the tool\'s default'),
      fallback: z.array(z.string()).optional().describe('Models to try, in order, if that one is out of quota, signed out or stuck'),
      isolate: z.boolean().optional().describe('Work on a new git branch in a separate worktree. Set this to run several tasks on one project at once; merge the branch afterwards'),
      review: z.boolean().optional().describe('Plan mode: the agent reads and reports, and must change nothing'),
      verify: z.string().optional().describe('Command to run in the folder afterwards, such as "npm test". Refused unless the user enabled it'),
      timeout_sec: z.number().int().positive().max(3600).optional().describe('Default 900'),
      idle_sec: z.number().int().min(0).max(3600).optional().describe('Stop when the agent says nothing for this long, and try the next fallback model. Default 300. Raise it for a task with long silent commands; 0 turns it off'),
      auto: z.boolean().optional().describe('Auto-approve permissions. Refused unless the user enabled it'),
    }),
  }, async (input) => reply(start(input)))

  server.registerTool('delegate_result', {
    description: 'Wait for a job and return its status: running, done, verify_failed, blocked, quota, stalled, timeout, cancelled or failed. If still running, call again. "done" means the agent finished, not that the code is correct.',
    inputSchema: z.object({
      job_id: z.string(),
      wait_sec: z.number().min(0).max(MAX_WAIT).optional().describe('How long to wait before answering. Default 50'),
    }),
  }, async ({ job_id, wait_sec = 50 }) => reply(await settle(job(job_id), wait_sec)))

  server.registerTool('delegate_cancel', {
    description: 'Stop a running job. Files it already changed stay changed.',
    inputSchema: z.object({ job_id: z.string() }),
  }, async ({ job_id }) => {
    const j = job(job_id)
    j.stop.abort()
    return reply(await settle(j, MAX_WAIT))
  })

  server.registerTool('delegate_tools', {
    description: 'Which coding agents are installed on this machine.',
    inputSchema: z.object({}),
  }, async () => reply(Object.fromEntries(['agy', 'opencode'].map((tool) => {
    const bin = findBin(tool)
    return [tool, { installed: !!bin && fs.existsSync(bin), path: bin }]
  }))))

  return server
}

// Do not leave agents editing files after the client has gone.
const stopAll = () => jobs.forEach((j) => j.stop.abort())
process.stdin.on('end', () => { stopAll(); process.exit(0) })
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { stopAll(); process.exit(0) })

serveStdio(createServer)
