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

function setup(mode) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'delegate-'))
  fs.writeFileSync(path.join(dir, 'old.txt'), 'old')
  return { dir, env: { ...process.env, DELEGATE_AGY_BIN: fake, DELEGATE_OPENCODE_BIN: fake, FAKE_MODE: mode } }
}

test('stalled: a silent agent is stopped long before the time limit', async () => {
  const { dir, env } = setup('stall')
  const started = Date.now()
  const r = await run({ tool: 'opencode', dir, task: 't', model: 'stuck', env, idleSec: 2, timeoutSec: 60 })
  assert.equal(r.status, 'stalled')
  assert.match(r.error, /no output for 2s/)
  assert.ok(Date.now() - started < 15000)
})

test('stalled: the next model is tried while no file has changed', async () => {
  const { dir, env } = setup('stall')
  const r = await run({ tool: 'opencode', dir, task: 't', model: 'stuck', fallback: ['spare'], env, idleSec: 2 })
  assert.equal(r.status, 'done')
  assert.deepEqual(r.attempts.map((a) => [a.model, a.status]), [['stuck', 'stalled'], ['spare', 'done']])
})

test('stalled: no other model is tried on half-edited files', async () => {
  const { dir, env } = setup('stall')
  const r = await run({ tool: 'opencode', dir, task: 't', model: 'stuck-edit', fallback: ['spare'], env, idleSec: 2 })
  assert.equal(r.status, 'stalled')
  assert.deepEqual(r.changed.added, ['new.txt'])
})

test('stalled: a slow agent that keeps reporting is left alone', async () => {
  const { dir, env } = setup('slow')
  const r = await run({ tool: 'opencode', dir, task: 't', env, idleSec: 2 })
  assert.equal(r.status, 'done')
})

test('stalled: idle 0 turns the limit off, and the time limit still holds', async () => {
  const { dir, env } = setup('stall')
  const r = await run({ tool: 'opencode', dir, task: 't', model: 'stuck', env, idleSec: 0, timeoutSec: 3 })
  assert.equal(r.status, 'timeout')
})

test('changed: a file saved again with the same content is not a change', async () => {
  const { dir, env } = setup('rewrite-same')
  const r = await run({ tool: 'opencode', dir, task: 't', env })
  assert.deepEqual(r.changed, { added: [], modified: [], deleted: [] })
})

test('denied: finished work is done, checked, and still lists what was refused', async () => {
  const { dir, env } = setup('denied-then-done')
  const r = await run({ tool: 'opencode', dir, task: 't', env, verify: 'node -e "process.exit(0)"' })
  assert.equal(r.status, 'done')
  assert.equal(r.verify.passed, true)
  assert.deepEqual(r.denied, ['bash: docker images'])
})

test('denied: an agent that did not finish stays blocked', async () => {
  const { dir, env } = setup('denied-then-failed')
  const r = await run({ tool: 'opencode', dir, task: 't', env })
  assert.equal(r.status, 'blocked')
})

test('command line: a stalled run has its own exit code', () => {
  const { dir, env } = setup('stall')
  const r = spawnSync(process.execPath, [path.join(here, '..', 'delegate.mjs'), 'opencode', '--dir', dir, '--model', 'stuck', '--idle', '2', 't'], { env, encoding: 'utf8' })
  assert.equal(r.status, 6, r.stderr)
  assert.equal(JSON.parse(r.stdout).status, 'stalled')
})
