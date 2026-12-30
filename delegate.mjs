#!/usr/bin/env node
// One command for handing a coding task to Antigravity (agy) or opencode.
import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

const IGNORED = new Set(['.git', 'node_modules', '.venv', '__pycache__', 'dist', 'build', '.next', 'target'])
// Windows caps a command line near 32k characters and the task travels on it.
const MAX_TASK = 30000

const TOOLS = {
  agy: {
    onPath: ['agy'],
    installed: (env, p) => (env.LOCALAPPDATA ? [p.join(env.LOCALAPPDATA, 'agy', 'bin', 'agy.exe')] : []),
    fallback: (env, p) => (env.HOME ? [p.join(env.HOME, '.local', 'bin', 'agy')] : []),
    args: ({ task, session, model, auto }) => [
      '-p', task,
      '--output-format', 'stream-json',
      '--mode', 'accept-edits',
      // Without this agy may hand the work to a shared server that outlives a timeout.
      '--no-server',
      ...(session ? ['--conversation', session] : []),
      ...(model ? ['--model', model] : []),
      ...(auto ? ['--dangerously-skip-permissions'] : []),
    ],
    read(event, result) {
      if (event.event === 'init') result.sessionId = event.conversation_id
      if (event.event === 'step_update') {
        const step = event.step_update
        if (step.step_type !== 'tool') return
        const p = step.tool_info?.parameters ?? {}
        const line = `${step.tool_name} ${p.CommandLine ?? p.Path ?? ''}`.trim()
        if (step.state === 'ACTIVE') return line
        if (step.state === 'ERROR' && /permission|denied/i.test(step.tool_info?.error?.message ?? '')) {
          result.denied.push(line.replace(' ', ': '))
        }
      }
      if (event.event === 'result') {
        const r = event.result
        result.finished = true
        result.sessionId = r.conversation_id ?? result.sessionId
        result.reply = (r.response ?? '').trim()
        if (r.status !== 'SUCCESS') result.error = r.error ?? `agy ended with status ${r.status}`
        if (r.denied_actions?.length && !result.denied.length) {
          result.denied.push(...r.denied_actions.map((d) => d.display_name ?? d.action))
        }
      }
    },
  },

  opencode: {
    // v2 first: an older v1 `opencode` can sit earlier on PATH and reject a v2 config.
    onPath: ['opencode2', 'opencode'],
    installed: (env, p) => (env.APPDATA ? [p.join(env.APPDATA, 'npm', 'node_modules', '@opencode', 'cli', 'bin', 'opencode.exe')] : []),
    fallback: () => [],
    args: ({ task, session, model, auto }) => [
      'run', '--format', 'json',
      // A private server, so stopping this process stops the work.
      '--standalone',
      ...(session ? ['--session', session] : []),
      ...(model ? ['--model', model] : []),
      ...(auto ? ['--auto'] : []),
      '--', task,
    ],
    read(event, result) {
      result.sessionId = event.sessionID ?? result.sessionId
      if (event.type === 'text') {
        result.finished = true
        result.reply = event.part.text.trim()
      }
      if (event.type === 'error') result.error = event.error?.message ?? JSON.stringify(event.error)
      if (event.type === 'tool_use') {
        const { tool, state } = event.part
        const line = `${tool} ${state.input?.command ?? state.input?.path ?? ''}`.trim()
        if (state.status === 'error' && /permission|denied|rejected/i.test(JSON.stringify(state.error ?? ''))) {
          result.denied.push(line.replace(' ', ': '))
        }
        return line
      }
    },
  },
}

// Where a tool lives on this machine, or null. The last three arguments exist for tests.
export function findBin(tool, env = process.env, { platform, delimiter } = { platform: process.platform, delimiter: path.delimiter }, exists = fs.existsSync) {
  const override = env[`DELEGATE_${tool.toUpperCase()}_BIN`]
  if (override) return override
  const adapter = TOOLS[tool]
  const win = platform === 'win32'
  const p = win ? path.win32 : path.posix
  const dirs = (env.PATH ?? env.Path ?? '').split(delimiter).filter(Boolean)
  // Windows can only start a real .exe this way, not an npm .cmd shim.
  const onPath = adapter.onPath.flatMap((name) => dirs.map((d) => p.join(d, win ? `${name}.exe` : name)))
  const candidates = win
    ? [...adapter.installed(env, p), ...onPath]
    : [...onPath, ...adapter.fallback(env, p)]
  return candidates.find((c) => exists(c)) ?? null
}

function snapshot(root) {
  const files = new Map()
  const walk = (dir) => {
    let entries
    // A folder we are not allowed to read should not sink the whole run.
    try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const entry of entries) {
      if (IGNORED.has(entry.name)) continue
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (entry.isFile()) {
        const s = fs.statSync(full)
        files.set(path.relative(root, full).replaceAll('\\', '/'), `${s.mtimeMs}:${s.size}`)
      }
    }
  }
  walk(root)
  return files
}

function diff(before, after) {
  return {
    added: [...after.keys()].filter((f) => !before.has(f)).sort(),
    modified: [...after.keys()].filter((f) => before.has(f) && before.get(f) !== after.get(f)).sort(),
    deleted: [...before.keys()].filter((f) => !after.has(f)).sort(),
  }
}

function killTree(child) {
  if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'])
  else process.kill(-child.pid, 'SIGKILL')
}

export async function run({ tool, dir, task, session, model, auto = false, timeoutSec = 900, env = process.env, onProgress = () => {}, signal }) {
  const adapter = TOOLS[tool]
  if (!adapter) throw new Error(`tool must be one of: ${Object.keys(TOOLS).join(', ')}`)
  const root = path.resolve(dir ?? '.')
  if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) throw new Error(`folder not found: ${root}`)
  if (!task?.trim()) throw new Error('no task given')
  if (task.length > MAX_TASK) throw new Error(`task is over ${MAX_TASK} characters: put the detail in a file in the folder and point to it`)

  let bin = findBin(tool, env)
  if (!bin) throw new Error(`${tool} not found: install it or set DELEGATE_${tool.toUpperCase()}_BIN to its path`)
  let args = adapter.args({ task, session, model, auto })
  if (bin.endsWith('.mjs')) [bin, args] = [process.execPath, [bin, ...args]]

  const result = { status: 'failed', tool, sessionId: session ?? null, reply: '', changed: null, denied: [], error: null, durationSec: 0 }
  const before = snapshot(root)
  const started = Date.now()
  let stderr = ''
  let buffer = ''
  let timedOut = false

  const handle = (line) => {
    let event
    try { event = JSON.parse(line) } catch { return }
    const progress = adapter.read(event, result)
    if (progress) onProgress(progress)
  }

  const code = await new Promise((resolve) => {
    const child = spawn(bin, args, {
      cwd: root,
      env: { ...env, PWD: root },
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
    })
    const timer = setTimeout(() => { timedOut = true; killTree(child) }, timeoutSec * 1000)
    const cancel = () => killTree(child)
    signal?.addEventListener('abort', cancel, { once: true })
    if (signal?.aborted) cancel()
    child.stdout.setEncoding('utf8').on('data', (chunk) => {
      const lines = (buffer + chunk).split('\n')
      buffer = lines.pop()
      lines.forEach(handle)
    })
    child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr = (stderr + chunk).slice(-4000) })
    child.on('error', (e) => { clearTimeout(timer); stderr = e.message; resolve(-1) })
    child.on('close', (c) => { clearTimeout(timer); resolve(c) })
  })
  if (buffer) handle(buffer)

  result.changed = diff(before, snapshot(root))
  result.durationSec = Math.round((Date.now() - started) / 1000)
  const { finished } = result
  delete result.finished

  if (signal?.aborted) {
    result.status = 'cancelled'
  } else if (timedOut) {
    result.status = 'timeout'
    result.error = `stopped after ${timeoutSec}s`
  } else if (result.denied.length) {
    result.status = 'blocked'
  } else if (code === 0 && finished && !result.error) {
    result.status = 'done'
  } else {
    result.error ??= stderr.replace(/\x1b\[[0-9;]*m/g, '').trim() || `exited with code ${code} and no reply`
  }
  return result
}

const USAGE = `Usage: node delegate.mjs <agy|opencode> [options] <task...>

  --dir <folder>       project folder to work in (default: current)
  --task-file <file>   read the task from a file
  --session <id>       continue an earlier run
  --model <id>         model to use
  --timeout <seconds>  stop after this long (default: 900)
  --auto               auto-approve permissions (agy: everything, including commands)

Progress goes to stderr, one JSON result to stdout.
Exit code: 0 done, 2 blocked on a permission, 3 timeout, 1 failed.`

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      dir: { type: 'string' },
      'task-file': { type: 'string' },
      session: { type: 'string' },
      model: { type: 'string' },
      timeout: { type: 'string' },
      auto: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
  })
  const [tool, ...words] = positionals
  if (values.help || !tool) return console.log(USAGE)
  const timeoutSec = values.timeout === undefined ? undefined : Number(values.timeout)
  if (timeoutSec !== undefined && !(timeoutSec > 0)) throw new Error('--timeout must be a positive number of seconds')

  const result = await run({
    tool,
    dir: values.dir,
    task: values['task-file'] ? fs.readFileSync(values['task-file'], 'utf8') : words.join(' '),
    session: values.session,
    model: values.model,
    auto: values.auto,
    timeoutSec,
    onProgress: (line) => process.stderr.write(`[${tool}] ${line}${os.EOL}`),
  })
  console.log(JSON.stringify(result, null, 2))
  process.exitCode = { done: 0, blocked: 2, timeout: 3 }[result.status] ?? 1
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))) {
  main().catch((e) => {
    console.error(e.message)
    process.exitCode = 1
  })
}
