import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'

const here = path.dirname(fileURLToPath(import.meta.url))
const fake = path.join(here, 'fake-agent.mjs')

async function connect(t, mode, extra = {}) {
  const client = new Client({ name: 'test', version: '1' })
  await client.connect(new StdioClientTransport({
    command: process.execPath,
    args: [path.join(here, '..', 'mcp.mjs')],
    env: { ...process.env, DELEGATE_AGY_BIN: fake, DELEGATE_OPENCODE_BIN: fake, FAKE_MODE: mode, ...extra },
  }))
  t.after(() => client.close())
  const call = async (name, args = {}) => {
    const r = await client.callTool({ name, arguments: args })
    const text = r.content[0].text
    return { isError: !!r.isError, text, data: r.isError ? null : JSON.parse(text) }
  }
  return { client, call }
}

function project() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'delegate-'))
  fs.writeFileSync(path.join(dir, 'old.txt'), 'old')
  fs.writeFileSync(path.join(dir, 'gone.txt'), 'bye')
  return dir
}

test('offers the four tools', async (t) => {
  const { client } = await connect(t, 'agy-ok')
  const { tools } = await client.listTools()
  assert.deepEqual(tools.map((x) => x.name).sort(), ['delegate_cancel', 'delegate_result', 'delegate_start', 'delegate_tools'])
})

test('start returns a job at once and result returns the outcome', async (t) => {
  const { call } = await connect(t, 'agy-ok')
  const started = await call('delegate_start', { tool: 'agy', dir: project(), task: 'do it' })
  assert.equal(started.data.status, 'running')
  const done = await call('delegate_result', { job_id: started.data.job_id })
  assert.equal(done.data.status, 'done')
  assert.equal(done.data.sessionId, 'conv-1')
  assert.deepEqual(done.data.changed.added, ['new.txt'])
})

test('a long job reports running, blocks a second job in that folder, and can be cancelled', async (t) => {
  const { call } = await connect(t, 'hang')
  const dir = project()
  const { data } = await call('delegate_start', { tool: 'opencode', dir, task: 't' })
  const waiting = await call('delegate_result', { job_id: data.job_id, wait_sec: 1 })
  assert.equal(waiting.data.status, 'running')
  const second = await call('delegate_start', { tool: 'agy', dir, task: 't' })
  assert.ok(second.isError)
  assert.match(second.text, /already running/)
  const cancelled = await call('delegate_cancel', { job_id: data.job_id })
  assert.equal(cancelled.data.status, 'cancelled')
})

test('auto-approve is refused unless the machine owner turned it on', async (t) => {
  const off = await connect(t, 'agy-ok')
  const refused = await off.call('delegate_start', { tool: 'agy', dir: project(), task: 't', auto: true })
  assert.ok(refused.isError)
  assert.match(refused.text, /DELEGATE_ALLOW_AUTO/)

  const on = await connect(t, 'agy-ok', { DELEGATE_ALLOW_AUTO: '1' })
  const allowed = await on.call('delegate_start', { tool: 'agy', dir: project(), task: 't', auto: true })
  assert.equal(allowed.data.status, 'running')
})

test('a check command is refused unless the machine owner turned it on', async (t) => {
  const off = await connect(t, 'opencode-ok')
  const refused = await off.call('delegate_start', { tool: 'opencode', dir: project(), task: 't', verify: 'node -v' })
  assert.ok(refused.isError)
  assert.match(refused.text, /DELEGATE_ALLOW_VERIFY/)

  const on = await connect(t, 'opencode-ok', { DELEGATE_ALLOW_VERIFY: '1' })
  const { data } = await on.call('delegate_start', { tool: 'opencode', dir: project(), task: 't', verify: 'node -v' })
  const done = await on.call('delegate_result', { job_id: data.job_id })
  assert.equal(done.data.verify.passed, true)
})

test('mistakes come back as readable errors', async (t) => {
  const { call } = await connect(t, 'agy-ok')
  assert.match((await call('delegate_start', { tool: 'agy', dir: 'relative/path', task: 't' })).text, /absolute/)
  assert.match((await call('delegate_start', { tool: 'agy', dir: path.join(os.tmpdir(), 'no-such-folder-x1'), task: 't' })).text, /folder not found/)
  assert.match((await call('delegate_result', { job_id: 'nope' })).text, /unknown job/)
})

test('lists which coding tools are installed', async (t) => {
  const { call } = await connect(t, 'agy-ok')
  const { data } = await call('delegate_tools')
  assert.equal(data.agy.installed, true)
  assert.equal(data.opencode.installed, true)
})
