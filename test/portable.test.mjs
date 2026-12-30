import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { findBin, run } from '../delegate.mjs'

const fake = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fake-agent.mjs')
const has = (...files) => (f) => files.includes(f)
const win = { platform: 'win32', delimiter: ';' }
const nix = { platform: 'linux', delimiter: ':' }

test('an override always wins', () => {
  assert.equal(findBin('agy', { DELEGATE_AGY_BIN: '/x/agy' }, nix, has()), '/x/agy')
})

test('windows: uses the known install folders', () => {
  const env = { LOCALAPPDATA: 'C:\\L', APPDATA: 'C:\\R', PATH: '' }
  const agy = 'C:\\L\\agy\\bin\\agy.exe'
  const oc = 'C:\\R\\npm\\node_modules\\@opencode\\cli\\bin\\opencode.exe'
  assert.equal(findBin('agy', env, win, has(agy)), agy)
  assert.equal(findBin('opencode', env, win, has(oc)), oc)
})

test('mac and linux: searches PATH, preferring opencode2 over a possibly old opencode', () => {
  const env = { PATH: '/a:/b', HOME: '/h' }
  assert.equal(findBin('agy', env, nix, has('/b/agy')), '/b/agy')
  assert.equal(findBin('opencode', env, nix, has('/a/opencode', '/b/opencode2')), '/b/opencode2')
  assert.equal(findBin('opencode', env, nix, has('/a/opencode')), '/a/opencode')
})

test('a tool that is not installed returns null', () => {
  assert.equal(findBin('agy', { PATH: '/a', HOME: '/h' }, nix, has()), null)
})

test('cancelling stops the tool', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'delegate-'))
  const stop = new AbortController()
  const env = { ...process.env, DELEGATE_OPENCODE_BIN: fake, FAKE_MODE: 'hang' }
  setTimeout(() => stop.abort(), 300)
  const r = await run({ tool: 'opencode', dir, task: 't', env, signal: stop.signal, timeoutSec: 20 })
  assert.equal(r.status, 'cancelled')
})

test('the command still runs when started through a link, as npm installs it on mac and linux', () => {
  const link = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'delegate-')), 'linked')
  fs.symlinkSync(path.join(path.dirname(fake), '..'), link, 'junction')
  const r = spawnSync(process.execPath, [path.join(link, 'delegate.mjs'), '--help'], { encoding: 'utf8' })
  assert.match(r.stdout, /Usage:/)
})
