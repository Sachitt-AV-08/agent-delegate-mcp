#!/usr/bin/env node
// One command for handing a coding task to Antigravity (agy) or opencode.
import { spawn, spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

const IGNORED = new Set(['.git', 'node_modules', '.venv', '__pycache__', 'dist', 'build', '.next', 'target', '.pytest_cache'])
// Windows caps a command line near 32k characters and the task travels on it.
const MAX_TASK = 30000
// A reply lands in the calling agent's context, so it is capped.
const MAX_REPLY = 20000
const VERIFY_TIMEOUT_SEC = 600
// An agent this long without a word is stuck. A long command inside it is silent too, so do not go much lower.
const IDLE_SEC = 300
// Bigger files are compared by time and size: reading them all would hold up every run.
const MAX_HASH_BYTES = 5_000_000
const REVIEW_PREFIX = 'Review only: do not edit any file and do not run any command. Read the files you need and report what you find.\n\n'
const OUT_OF_QUOTA = /rate.?limit|quota|too many requests|resource.?exhausted/i

const TOOLS = {
  agy: {
    onPath: ['agy'],
    installed: (env, p) => (env.LOCALAPPDATA ? [p.join(env.LOCALAPPDATA, 'agy', 'bin', 'agy.exe')] : []),
    fallback: (env, p) => (env.HOME ? [p.join(env.HOME, '.local', 'bin', 'agy')] : []),
    args: ({ task, session, model, auto, review, logFile }) => [
      '-p', task,
      '--output-format', 'stream-json',
      '--mode', review ? 'plan' : 'accept-edits',
      // Without this agy may hand the work to a shared server that outlives a timeout.
      '--no-server',
      ...(session ? ['--conversation', session] : []),
      ...(model ? ['--model', model] : []),
      ...(auto ? ['--dangerously-skip-permissions'] : []),
      '--log-file', logFile,
    ],
    // Out of quota, agy retries silently until the timeout. Only its log says so.
    logQuota: (log) => /RESOURCE_EXHAUSTED \(code 429\)[^\n]*Resets in ((?:\d+h)?(?:\d+m)?(?:\d+s)?)/.exec(log)?.[1],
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
    args: ({ task, session, model, auto, review }) => [
      'run', '--format', 'json',
      // A private server, so stopping this process stops the work.
      '--standalone',
      ...(session ? ['--session', session] : []),
      ...(model ? ['--model', model] : []),
      ...(auto ? ['--auto'] : []),
      ...(review ? ['--agent', 'plan'] : []),
      '--', task,
    ],
    read(event, result) {
      result.sessionId = event.sessionID ?? result.sessionId
      if (event.type === 'text') {
        result.finished = true
        result.reply = event.part.text.trim()
      }
      if (event.type === 'error') {
        result.error = event.error?.message ?? JSON.stringify(event.error)
        if (event.error?.status === 429 || OUT_OF_QUOTA.test(result.error)) result.quota = true
        if (event.error?.type === 'provider.auth') result.retryable = true
      }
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

// What a file holds, so that saving it again unchanged is not a change.
function fingerprint(file) {
  const s = fs.statSync(file)
  const stamp = `${s.mtimeMs}:${s.size}`
  if (s.size > MAX_HASH_BYTES) return stamp
  // Unreadable, or locked by another program: fall back to its time and size.
  try { return createHash('sha1').update(fs.readFileSync(file)).digest('hex') } catch { return stamp }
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
        files.set(path.relative(root, full).replaceAll('\\', '/'), fingerprint(full))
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
  else {
    try { process.kill(-child.pid, 'SIGKILL') } catch { /* already gone */ }
  }
}

// Starts a program and resolves with its exit code, stopping the whole process tree on timeout or cancel.
function execute(file, args, { cwd, env, timeoutSec, signal, shell = false, onStdout, onStderr, watch }) {
  return new Promise((resolve) => {
    const child = spawn(file, args, {
      cwd,
      env: { ...env, PWD: cwd },
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
      shell,
    })
    let timedOut = false
    const stop = () => killTree(child)
    const timer = setTimeout(() => { timedOut = true; stop() }, timeoutSec * 1000)
    const poll = watch && setInterval(() => watch(stop), 1000)
    signal?.addEventListener('abort', stop, { once: true })
    if (signal?.aborted) stop()
    const finish = (code, error) => {
      clearTimeout(timer)
      clearInterval(poll)
      signal?.removeEventListener('abort', stop)
      resolve({ code, timedOut, error })
    }
    child.stdout.setEncoding('utf8').on('data', onStdout)
    child.stderr.setEncoding('utf8').on('data', onStderr)
    child.on('error', (e) => finish(-1, e.message))
    child.on('close', (code) => finish(code))
  })
}

// One call to one tool with one model.
async function attempt({ tool, root, task, session, model, auto, review, timeoutSec, idleSec, env, onProgress, signal }) {
  const adapter = TOOLS[tool]
  let bin = findBin(tool, env)
  if (!bin) throw new Error(`${tool} not found: install it or set DELEGATE_${tool.toUpperCase()}_BIN to its path`)
  const logFile = path.join(os.tmpdir(), `delegate-${randomUUID()}.log`)
  let args = adapter.args({ task, session, model, auto, review, logFile })
  if (bin.endsWith('.mjs')) [bin, args] = [process.execPath, [bin, ...args]]

  const result = { status: 'failed', sessionId: session ?? null, reply: '', denied: [], error: null }
  let stderr = ''
  let buffer = ''
  let heard = Date.now()
  let stalled = false
  const handle = (line) => {
    let event
    try { event = JSON.parse(line) } catch { return }
    const progress = adapter.read(event, result)
    if (progress) onProgress(progress)
  }
  const checkQuota = (stop) => {
    if (!adapter.logQuota || result.quota) return
    let log
    try { log = fs.readFileSync(logFile, 'utf8') } catch { return }
    const resets = adapter.logQuota(log)
    if (!resets) return
    result.quota = true
    result.error = `out of quota${model ? ` for ${model}` : ''}, resets in ${resets}`
    stop?.()
  }

  const ended = await execute(bin, args, {
    cwd: root, env, timeoutSec, signal,
    watch: (stop) => {
      checkQuota(stop)
      if (idleSec && !result.quota && Date.now() - heard > idleSec * 1000) {
        stalled = true
        stop()
      }
    },
    onStdout: (chunk) => {
      heard = Date.now()
      const lines = (buffer + chunk).split('\n')
      buffer = lines.pop()
      lines.forEach(handle)
    },
    onStderr: (chunk) => { stderr = (stderr + chunk).slice(-4000) },
  })
  if (buffer) handle(buffer)
  if (!result.finished) checkQuota()
  fs.rmSync(logFile, { force: true })

  if (signal?.aborted) {
    result.status = 'cancelled'
  } else if (result.quota) {
    result.status = 'quota'
  } else if (stalled) {
    result.status = 'stalled'
    result.error = `no output for ${idleSec}s, so it was stopped`
  } else if (ended.timedOut) {
    result.status = 'timeout'
    result.error = `stopped after ${timeoutSec}s`
  } else if (result.denied.length) {
    result.status = 'blocked'
    // It went on after the refusal and came to an end. `run` decides, once it knows what changed.
    result.completed = ended.code === 0 && result.finished && !result.error && result.reply !== ''
  } else if (ended.code === 0 && result.finished && !result.error) {
    result.status = 'done'
  } else {
    result.error ??= (ended.error ?? stderr).replace(/\x1b\[[0-9;]*m/g, '').trim() || `exited with code ${ended.code} and no reply`
  }
  return result
}

async function check(command, { root, env, signal }) {
  let output = ''
  const keep = (chunk) => { output = (output + chunk).slice(-4000) }
  const { code, timedOut } = await execute(command, [], {
    cwd: root, env, signal, shell: true, timeoutSec: VERIFY_TIMEOUT_SEC, onStdout: keep, onStderr: keep,
  })
  return { command, passed: code === 0 && !timedOut, exitCode: code, output: output.trim() }
}

function git(cwd, ...args) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8' })
  return { ok: r.status === 0, out: (r.stdout ?? '').trim(), err: (r.stderr ?? r.error?.message ?? '').trim() }
}

// A separate checkout on its own branch, so several agents can work on one project at once.
function createWorktree(root, env) {
  const top = git(root, 'rev-parse', '--show-toplevel')
  if (!top.ok || !git(root, 'rev-parse', '--verify', 'HEAD').ok) {
    throw new Error('isolate needs a git repository with at least one commit')
  }
  const sub = git(root, 'rev-parse', '--show-prefix').out
  const id = randomUUID().slice(0, 8)
  const home = env.DELEGATE_WORKTREE_DIR || path.join(os.homedir(), '.agent-delegate', 'worktrees')
  const worktree = path.join(home, id)
  const branch = `delegate/${id}`
  fs.mkdirSync(home, { recursive: true })
  const dirty = git(root, 'status', '--porcelain').out !== ''
  const added = git(root, 'worktree', 'add', '-q', '-b', branch, worktree)
  if (!added.ok) throw new Error(`could not create a worktree: ${added.err}`)
  const dir = path.join(worktree, sub)
  fs.mkdirSync(dir, { recursive: true })
  return { repo: path.resolve(top.out), worktree, branch, dir, dirty }
}

function removeWorktree({ repo, worktree, branch }) {
  git(repo, 'worktree', 'remove', '--force', worktree)
  git(repo, 'branch', '-D', branch)
}

// Commits the agent's work to its branch. Hooks run as usual, so this can fail.
function finishWorktree(tree, task) {
  if (git(tree.worktree, 'status', '--porcelain').out === '') {
    // The agent may have committed by itself, which also leaves the folder clean.
    if (git(tree.repo, 'rev-list', '--count', `HEAD..${tree.branch}`).out === '0') {
      removeWorktree(tree)
      return null
    }
  }
  const info = { branch: tree.branch, worktree: tree.worktree, merge: `git merge ${tree.branch}` }
  const notes = tree.dirty ? ['the agent did not see your uncommitted changes'] : []
  if (git(tree.worktree, 'status', '--porcelain').out !== '') {
    git(tree.worktree, 'add', '-A')
    const committed = git(tree.worktree, 'commit', '-qm', `delegate: ${task.split('\n')[0].slice(0, 60)}`)
    if (!committed.ok) {
      delete info.merge
      notes.push(`could not commit, so the changes are only in the worktree: ${committed.err.slice(-500)}`)
    }
  }
  info.cleanup = `git worktree remove "${tree.worktree}" && git branch -d ${tree.branch}`
  if (notes.length) info.note = notes.join('. ')
  return info
}

export async function run({ tool, dir, task, session, model, fallback = [], review = false, verify, isolate = false, auto = false, timeoutSec = 900, idleSec = IDLE_SEC, env = process.env, onProgress = () => {}, signal }) {
  if (!TOOLS[tool]) throw new Error(`tool must be one of: ${Object.keys(TOOLS).join(', ')}`)
  const root = path.resolve(dir ?? '.')
  if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) throw new Error(`folder not found: ${root}`)
  if (!task?.trim()) throw new Error('no task given')
  if (review && (auto || verify)) throw new Error('review cannot be combined with auto or verify')
  const prompt = review ? REVIEW_PREFIX + task : task
  if (prompt.length > MAX_TASK) throw new Error(`task is over ${MAX_TASK} characters: put the detail in a file in the folder and point to it`)

  const tree = isolate ? createWorktree(root, env) : null
  const workdir = tree?.dir ?? root
  const before = snapshot(workdir)
  const started = Date.now()
  const attempts = []
  let last
  let changed
  for (const candidate of [model, ...fallback]) {
    last = await attempt({ tool, root: workdir, task: prompt, session, model: candidate, auto, review, timeoutSec, idleSec, env, onProgress, signal })
    changed = diff(before, snapshot(workdir))
    const touched = changed.added.length + changed.modified.length + changed.deleted.length
    // Refused something, found another way and did the work: `denied` still says what was refused.
    if (last.status === 'blocked' && last.completed && touched) last.status = 'done'
    attempts.push({ model: candidate ?? 'default', status: last.status, error: last.error })
    // Another model is only safe to try while the folder is as we found it.
    if (touched || !(last.status === 'quota' || last.status === 'stalled' || (last.status === 'failed' && last.retryable))) break
    if (candidate !== [model, ...fallback].at(-1)) onProgress(`${candidate ?? 'default model'} unavailable, trying the next model`)
  }

  const result = {
    status: last.status, tool, sessionId: last.sessionId, reply: last.reply.slice(0, MAX_REPLY),
    changed, denied: last.denied, error: last.error, durationSec: 0,
  }
  if (last.reply.length > MAX_REPLY) result.truncated = true
  if (attempts.length > 1) result.attempts = attempts
  if (review && result.status !== 'cancelled' && (changed.added.length || changed.modified.length || changed.deleted.length)) {
    result.status = 'failed'
    result.error = 'the review changed files: check the diff and undo what you do not want'
  }
  // Run the check after listing changes, so files it writes are not blamed on the agent.
  if (verify && result.status === 'done') {
    onProgress(`checking: ${verify}`)
    result.verify = await check(verify, { root: workdir, env, signal })
    if (signal?.aborted) result.status = 'cancelled'
    else if (!result.verify.passed) result.status = 'verify_failed'
  }
  result.durationSec = Math.round((Date.now() - started) / 1000)
  const isolated = tree && finishWorktree(tree, task)
  if (isolated) result.isolated = isolated
  return result
}

const USAGE = `Usage: node delegate.mjs <agy|opencode> [options] <task...>

  --dir <folder>       project folder to work in (default: current)
  --task-file <file>   read the task from a file
  --session <id>       continue an earlier run
  --model <id>         model to use
  --fallback <ids>     comma-separated models to try if that one is out of quota, signed out or stuck
  --isolate            work on a new branch in a separate git worktree
  --review             plan mode: read and report, change nothing
  --verify <command>   run this afterwards, for example "npm test"
  --timeout <seconds>  stop after this long (default: 900)
  --idle <seconds>     stop when the agent says nothing for this long (default: 300, 0 = off)
  --auto               auto-approve permissions (agy: everything, including commands)

Progress goes to stderr, one JSON result to stdout.
Exit code: 0 done, 2 blocked on a permission, 3 timeout, 4 check failed,
5 out of quota, 6 stalled, 1 failed.`

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      dir: { type: 'string' },
      'task-file': { type: 'string' },
      session: { type: 'string' },
      model: { type: 'string' },
      timeout: { type: 'string' },
      idle: { type: 'string' },
      auto: { type: 'boolean' },
      fallback: { type: 'string' },
      review: { type: 'boolean' },
      isolate: { type: 'boolean' },
      verify: { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
  })
  const [tool, ...words] = positionals
  if (values.help || !tool) return console.log(USAGE)
  const timeoutSec = values.timeout === undefined ? undefined : Number(values.timeout)
  if (timeoutSec !== undefined && !(timeoutSec > 0)) throw new Error('--timeout must be a positive number of seconds')
  const idleSec = values.idle === undefined ? undefined : Number(values.idle)
  if (idleSec !== undefined && !(idleSec >= 0)) throw new Error('--idle must be a number of seconds, or 0 to turn it off')

  const result = await run({
    tool,
    dir: values.dir,
    task: values['task-file'] ? fs.readFileSync(values['task-file'], 'utf8') : words.join(' '),
    session: values.session,
    model: values.model,
    auto: values.auto,
    fallback: values.fallback?.split(',').filter(Boolean),
    review: values.review,
    isolate: values.isolate,
    verify: values.verify,
    timeoutSec,
    idleSec,
    onProgress: (line) => process.stderr.write(`[${tool}] ${line}${os.EOL}`),
  })
  console.log(JSON.stringify(result, null, 2))
  process.exitCode = { done: 0, blocked: 2, timeout: 3, verify_failed: 4, quota: 5, stalled: 6 }[result.status] ?? 1
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))) {
  main().catch((e) => {
    console.error(e.message)
    process.exitCode = 1
  })
}
