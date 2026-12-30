import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'
import { run } from '../delegate.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const fake = path.join(here, 'fake-agent.mjs')
const temp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'delegate-'))
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()

function setup(mode) {
  const repo = temp()
  git(repo, 'init', '-q', '-b', 'main')
  git(repo, 'config', 'user.email', 't@example.com')
  git(repo, 'config', 'user.name', 't')
  fs.mkdirSync(path.join(repo, 'sub'))
  fs.writeFileSync(path.join(repo, 'sub', 'old.txt'), 'old')
  fs.writeFileSync(path.join(repo, 'sub', 'gone.txt'), 'bye')
  git(repo, 'add', '.')
  git(repo, 'commit', '-qm', 'start')
  const env = { ...process.env, DELEGATE_AGY_BIN: fake, DELEGATE_OPENCODE_BIN: fake, DELEGATE_WORKTREE_DIR: temp(), FAKE_MODE: mode }
  return { repo, dir: path.join(repo, 'sub'), env }
}

test('isolate: the work lands on its own branch and the project is untouched', async () => {
  const { repo, dir, env } = setup('agy-ok')
  const r = await run({ tool: 'agy', dir, task: 't', isolate: true, env })
  assert.equal(r.status, 'done')
  assert.equal(fs.readFileSync(path.join(dir, 'old.txt'), 'utf8'), 'old')
  assert.equal(git(repo, 'status', '--porcelain'), '')
  assert.match(r.isolated.branch, /^delegate\//)
  assert.deepEqual(r.changed.added, ['new.txt'])
  git(repo, 'merge', '-q', r.isolated.branch)
  assert.equal(fs.readFileSync(path.join(dir, 'new.txt'), 'utf8'), 'hi')
})

test('isolate: nothing changed leaves no branch or folder behind', async () => {
  const { repo, dir, env } = setup('opencode-read')
  const r = await run({ tool: 'opencode', dir, task: 't', isolate: true, env })
  assert.equal(r.status, 'done')
  assert.equal(r.isolated, undefined)
  assert.equal(git(repo, 'branch', '--list', 'delegate/*'), '')
  assert.deepEqual(fs.readdirSync(env.DELEGATE_WORKTREE_DIR), [])
})

test('isolate: warns that uncommitted work is not visible to the agent', async () => {
  const { dir, env } = setup('opencode-ok')
  fs.writeFileSync(path.join(dir, 'old.txt'), 'not committed')
  const r = await run({ tool: 'opencode', dir, task: 't', isolate: true, env })
  assert.match(r.isolated.note, /uncommitted/)
})

test('isolate: needs a git repository with a commit', async () => {
  const { env } = setup('opencode-ok')
  await assert.rejects(run({ tool: 'opencode', dir: temp(), task: 't', isolate: true, env }), /git repository/)
})

test('mcp: both agents can work on one project at the same time', async (t) => {
  const { dir, env } = setup('hang')
  const client = new Client({ name: 'test', version: '1' })
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [path.join(here, '..', 'mcp.mjs')], env }))
  t.after(() => client.close())
  const call = async (name, args) => {
    const r = await client.callTool({ name, arguments: args })
    return r.isError ? { error: r.content[0].text } : JSON.parse(r.content[0].text)
  }
  const a = await call('delegate_start', { tool: 'agy', dir, task: 'one', isolate: true })
  const b = await call('delegate_start', { tool: 'opencode', dir, task: 'two', isolate: true })
  assert.equal(a.status, 'running')
  assert.equal(b.status, 'running')
  const c = await call('delegate_start', { tool: 'agy', dir, task: 'three' })
  assert.equal(c.status, 'running', 'the project folder itself is still free')
  for (const j of [a, b, c]) assert.equal((await call('delegate_cancel', { job_id: j.job_id })).status, 'cancelled')
})
