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
  fs.writeFileSync(path.join(dir, 'gone.txt'), 'bye')
  const argsFile = dir + '.args.json'
  const env = { ...process.env, DELEGATE_AGY_BIN: fake, DELEGATE_OPENCODE_BIN: fake, FAKE_MODE: mode, FAKE_ARGS_FILE: argsFile }
  return { dir, env, seen: () => JSON.parse(fs.readFileSync(argsFile, 'utf8')) }
}

test('verify: a passing check is reported with its output', async () => {
  const { dir, env } = setup('opencode-ok')
  const r = await run({ tool: 'opencode', dir, task: 't', env, verify: 'node -e "console.log(123)"' })
  assert.equal(r.status, 'done')
  assert.equal(r.verify.passed, true)
  assert.match(r.verify.output, /123/)
})

test('verify: a failing check means the run is not done', async () => {
  const { dir, env } = setup('opencode-ok')
  const r = await run({ tool: 'opencode', dir, task: 't', env, verify: 'node -e "process.exit(1)"' })
  assert.equal(r.status, 'verify_failed')
  assert.equal(r.verify.exitCode, 1)
})

test('verify: files the check writes are not counted as the agent\'s changes', async () => {
  const { dir, env } = setup('opencode-ok')
  const r = await run({ tool: 'opencode', dir, task: 't', env, verify: 'node -e "require(\'fs\').writeFileSync(\'report.txt\',\'x\')"' })
  assert.deepEqual(r.changed.added, ['new.txt'])
})

test('quota: opencode 429 is reported as quota', async () => {
  const { dir, env } = setup('quota')
  const r = await run({ tool: 'opencode', dir, task: 't', model: 'empty', env })
  assert.equal(r.status, 'quota')
})

test('quota: agy is stopped as soon as its log says so, with the reset time', async () => {
  const { dir, env } = setup('quota')
  const started = Date.now()
  const r = await run({ tool: 'agy', dir, task: 't', model: 'empty', env, timeoutSec: 60 })
  assert.equal(r.status, 'quota')
  assert.match(r.error, /4h24m10s/)
  assert.ok(Date.now() - started < 15000)
})

test('fallback: the next model is tried, and both attempts are listed', async () => {
  for (const tool of ['agy', 'opencode']) {
    const { dir, env } = setup('quota')
    const r = await run({ tool, dir, task: 't', model: 'empty', fallback: ['spare'], env })
    assert.equal(r.status, 'done', tool)
    assert.deepEqual(r.attempts.map((a) => [a.model, a.status]), [['empty', 'quota'], ['spare', 'done']])
  }
})

test('review: uses plan mode and tells the agent to only read', async () => {
  const a = setup('agy-denied')
  await run({ tool: 'agy', dir: a.dir, task: 'check add()', review: true, env: a.env })
  const argv = a.seen().argv
  assert.equal(argv[argv.indexOf('--mode') + 1], 'plan')
  assert.match(argv[1], /do not edit/i)
  assert.match(argv[1], /check add\(\)$/)

  const o = setup('opencode-read')
  const r = await run({ tool: 'opencode', dir: o.dir, task: 't', review: true, env: o.env })
  assert.equal(r.status, 'done')
  const oargv = o.seen().argv
  assert.equal(oargv[oargv.indexOf('--agent') + 1], 'plan')
})

test('review: a reviewer that changes files has failed', async () => {
  const { dir, env } = setup('opencode-ok')
  const r = await run({ tool: 'opencode', dir, task: 't', review: true, env })
  assert.equal(r.status, 'failed')
  assert.match(r.error, /changed files/)
})

test('review cannot be combined with auto-approve', async () => {
  const { dir, env } = setup('opencode-read')
  await assert.rejects(run({ tool: 'opencode', dir, task: 't', review: true, auto: true, env }), /review/)
})

test('a very long reply is cut and marked', async () => {
  const { dir, env } = setup('long-reply')
  const r = await run({ tool: 'opencode', dir, task: 't', env })
  assert.equal(r.reply.length, 20000)
  assert.equal(r.truncated, true)
})

test('command line: --verify and --fallback work, verify failure exits 4', () => {
  const { dir, env } = setup('quota')
  const r = spawnSync(process.execPath, [path.join(here, '..', 'delegate.mjs'), 'opencode', '--dir', dir, '--model', 'empty', '--fallback', 'spare', '--verify', 'node -e "process.exit(1)"', 't'], { env, encoding: 'utf8' })
  assert.equal(r.status, 4, r.stderr)
  assert.equal(JSON.parse(r.stdout).attempts.length, 2)
})
