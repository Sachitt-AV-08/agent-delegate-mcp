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

if (mode === 'crash') {
  process.stderr.write('Configuration is invalid\n')
  process.exitCode = 3
}

if (mode === 'hang') {
  out({ type: 'step_start', sessionID: 'ses_3', part: {} })
  setInterval(() => {}, 1000)
}
