// Stands in for agy and opencode. Replays the event shapes captured from the real CLIs.
// FAKE_MODE picks the scenario; FAKE_ARGS_FILE receives argv for assertions.
import fs from 'node:fs'

const argv = process.argv.slice(2)
const mode = process.env.FAKE_MODE
const out = (o) => process.stdout.write(JSON.stringify(o) + '\n')
if (process.env.FAKE_ARGS_FILE) {
  fs.writeFileSync(process.env.FAKE_ARGS_FILE, JSON.stringify({ argv, cwd: process.cwd(), pwd: process.env.PWD }))
}

if (mode === 'agy-ok') {
  fs.writeFileSync('new.txt', 'hi')
  fs.writeFileSync('old.txt', 'changed content')
  fs.rmSync('gone.txt')
  out({ event: 'init', conversation_id: 'conv-1', init: {} })
  out({ event: 'step_update', step_update: { step_type: 'tool', state: 'ACTIVE', tool_name: 'write_file', tool_info: { parameters: { Path: 'new.txt' } } } })
  out({ event: 'result', result: { conversation_id: 'conv-1', status: 'SUCCESS', response: 'Done.\n' } })
}

if (mode === 'agy-denied') {
  out({ event: 'init', conversation_id: 'conv-2', init: {} })
  out({ event: 'step_update', step_update: { step_type: 'tool', state: 'ERROR', tool_name: 'run_command', tool_info: { parameters: { CommandLine: 'npm test' }, error: { message: 'permission check failed' } } } })
  out({ event: 'result', result: { conversation_id: 'conv-2', status: 'SUCCESS', response: '', denied_actions: [{ action: 'command', display_name: 'Bash' }] } })
}

if (mode === 'opencode-ok') {
  fs.writeFileSync('new.txt', 'hi')
  out({ type: 'step_start', sessionID: 'ses_1', part: {} })
  out({ type: 'tool_use', sessionID: 'ses_1', part: { tool: 'write', state: { status: 'completed', input: { path: 'new.txt' } } } })
  out({ type: 'text', sessionID: 'ses_1', part: { text: 'Created new.txt.' } })
}

if (mode === 'opencode-auth') {
  out({ type: 'error', sessionID: 'ses_2', error: { type: 'provider.auth', message: 'Your authentication token is invalid.' } })
  process.exitCode = 1
}

// Out of quota on model "empty" (opencode: an error; agy: a log line, then silence). Fine otherwise.
if (mode === 'quota') {
  const at = argv.indexOf('--model')
  if (at !== -1 && argv[at + 1] === 'empty') {
    const log = argv[argv.indexOf('--log-file') + 1]
    if (argv.includes('--log-file')) {
      fs.writeFileSync(log, 'E0101 RESOURCE_EXHAUSTED (code 429): You have exhausted your capacity. Resets in 4h24m10s.\n')
      setInterval(() => {}, 1000)
    } else {
      out({ type: 'error', sessionID: 'ses_q', error: { message: 'Rate limit exceeded', status: 429 } })
      process.exitCode = 1
    }
  } else if (argv.includes('--log-file')) {
    out({ event: 'result', result: { conversation_id: 'conv-q', status: 'SUCCESS', response: 'ok' } })
  } else {
    out({ type: 'text', sessionID: 'ses_ok', part: { text: 'ok' } })
  }
}

if (mode === 'long-reply') out({ type: 'text', sessionID: 'ses_l', part: { text: 'x'.repeat(50000) } })

if (mode === 'opencode-read') out({ type: 'text', sessionID: 'ses_r', part: { text: 'Looks wrong on line 1.' } })

// Stops talking on model "stuck"; "stuck-edit" changes a file first. Fine otherwise.
if (mode === 'stall') {
  const model = argv[argv.indexOf('--model') + 1]
  if (model === 'stuck' || model === 'stuck-edit') {
    if (model === 'stuck-edit') fs.writeFileSync('new.txt', 'half')
    out({ type: 'step_start', sessionID: 'ses_s', part: {} })
    setInterval(() => {}, 1000)
  } else out({ type: 'text', sessionID: 'ses_s', part: { text: 'ok' } })
}

// Slow, but it keeps reporting.
if (mode === 'slow') {
  let n = 0
  const timer = setInterval(() => {
    if (++n < 6) return out({ type: 'step_start', sessionID: 'ses_w', part: {} })
    clearInterval(timer)
    out({ type: 'text', sessionID: 'ses_w', part: { text: 'ok' } })
  }, 500)
}

// Refused one command, then did the work another way.
if (mode === 'denied-then-done' || mode === 'denied-then-failed') {
  fs.writeFileSync('new.txt', 'hi')
  out({ type: 'tool_use', sessionID: 'ses_d', part: { tool: 'bash', state: { status: 'error', input: { command: 'docker images' }, error: 'permission denied' } } })
  if (mode === 'denied-then-done') out({ type: 'text', sessionID: 'ses_d', part: { text: 'Created new.txt.' } })
  else process.exitCode = 1
}

// Saves a file with the content it already has.
if (mode === 'rewrite-same') {
  fs.writeFileSync('old.txt', 'old')
  fs.utimesSync('old.txt', new Date(), new Date(Date.now() + 5000))
  out({ type: 'text', sessionID: 'ses_n', part: { text: 'Nothing to change.' } })
}

if (mode === 'crash') {
  process.stderr.write('Configuration is invalid\n')
  process.exitCode = 3
}

if (mode === 'hang') {
  out({ type: 'step_start', sessionID: 'ses_3', part: {} })
  setInterval(() => {}, 1000)
}
