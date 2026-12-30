import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { run } from '../delegate.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const fake = path.join(here, 'fake-agent.mjs')
const cli = path.join(here, '..', 'delegate.mjs')

function setup(mode) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'delegate-'))
  fs.writeFileSync(path.join(dir, 'old.txt'), 'old')
  fs.writeFileSync(path.join(dir, 'gone.txt'), 'bye')
  const argsFile = dir + '.args.json'
  const env = { ...process.env, DELEGATE_AGY_BIN: fake, DELEGATE_OPENCODE_BIN: fake, FAKE_MODE: mode, FAKE_ARGS_FILE: argsFile }
  return { dir, env, seen: () => JSON.parse(fs.readFileSync(argsFile, 'utf8')) }
}

test('agy: reports done, session, reply and which files changed', async () => {
  const { dir, env } = setup('agy-ok')
  const r = await run({ tool: 'agy', dir, task: 'do it', env })
  assert.equal(r.status, 'done')
  assert.equal(r.sessionId, 'conv-1')
  assert.equal(r.reply, 'Done.')
  assert.deepEqual(r.changed, { added: ['new.txt'], modified: ['old.txt'], deleted: ['gone.txt'] })
})

test('agy: a denied command is blocked even though agy says SUCCESS', async () => {
  const { dir, env } = setup('agy-denied')
  const r = await run({ tool: 'agy', dir, task: 'do it', env })
  assert.equal(r.status, 'blocked')
  assert.deepEqual(r.denied, ['run_command: npm test'])
})

test('agy: edits allowed, commands not auto-approved by default', async () => {
  const { dir, env, seen } = setup('agy-ok')
  await run({ tool: 'agy', dir, task: 'do it', env })
  const { argv, cwd } = seen()
  assert.deepEqual(argv.slice(0, -2), ['-p', 'do it', '--output-format', 'stream-json', '--mode', 'accept-edits', '--no-server'])
  assert.equal(argv.at(-2), '--log-file')
  assert.equal(fs.realpathSync(cwd), fs.realpathSync(dir))
})

test('agy: session, model and auto are passed through', async () => {
  const { dir, env, seen } = setup('agy-ok')
  await run({ tool: 'agy', dir, task: 't', session: 'abc', model: 'm1', auto: true, env })
  assert.deepEqual(seen().argv.slice(7, -2), ['--conversation', 'abc', '--model', 'm1', '--dangerously-skip-permissions'])
})

test('opencode: reports done, session and reply', async () => {
  const { dir, env, seen } = setup('opencode-ok')
  const r = await run({ tool: 'opencode', dir, task: '--help me', env })
  assert.equal(r.status, 'done')
  assert.equal(r.sessionId, 'ses_1')
  assert.equal(r.reply, 'Created new.txt.')
  assert.deepEqual(r.changed.added, ['new.txt'])
  const { argv, pwd } = seen()
  assert.deepEqual(argv, ['run', '--format', 'json', '--standalone', '--', '--help me'])
  assert.equal(pwd, path.resolve(dir))
})

test('opencode: provider error is a failure with its message', async () => {
  const { dir, env } = setup('opencode-auth')
  const r = await run({ tool: 'opencode', dir, task: 't', env })
  assert.equal(r.status, 'failed')
  assert.match(r.error, /token is invalid/)
})

test('a crash with no events reports stderr', async () => {
  const { dir, env } = setup('crash')
  const r = await run({ tool: 'opencode', dir, task: 't', env })
  assert.equal(r.status, 'failed')
  assert.match(r.error, /Configuration is invalid/)
})

test('a hung tool is stopped at the timeout and keeps its session id', async () => {
  const { dir, env } = setup('hang')
  const r = await run({ tool: 'opencode', dir, task: 't', timeoutSec: 1, env })
  assert.equal(r.status, 'timeout')
  assert.equal(r.sessionId, 'ses_3')
})

test('rejects an unknown tool and a missing folder', async () => {
  await assert.rejects(run({ tool: 'vim', dir: here, task: 't' }), /tool must be/)
  await assert.rejects(run({ tool: 'agy', dir: path.join(here, 'nope'), task: 't' }), /folder not found/)
})

test('command line: prints JSON on stdout, progress on stderr, exit code by status', () => {
  const ok = setup('agy-ok')
  const a = spawnSync(process.execPath, [cli, 'agy', '--dir', ok.dir, 'do', 'it'], { env: ok.env, encoding: 'utf8' })
  assert.equal(a.status, 0, a.stderr)
  assert.equal(JSON.parse(a.stdout).status, 'done')
  assert.match(a.stderr, /write_file new\.txt/)
  assert.equal(ok.seen().argv[1], 'do it')

  const bad = setup('agy-denied')
  const b = spawnSync(process.execPath, [cli, 'agy', '--dir', bad.dir, 'x'], { env: bad.env, encoding: 'utf8' })
  assert.equal(b.status, 2)
})

test('command line: a task can come from a file', () => {
  const { dir, env, seen } = setup('agy-ok')
  const taskFile = dir + '.task.md'
  fs.writeFileSync(taskFile, 'line one\nline "two"')
  spawnSync(process.execPath, [cli, 'agy', '--dir', dir, '--task-file', taskFile], { env, encoding: 'utf8' })
  assert.equal(seen().argv[1], 'line one\nline "two"')
})
