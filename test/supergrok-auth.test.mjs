import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, statSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SuperGrokLoginCoordinator } from '../lib/cursor-sdk/supergrok-auth.js'

test('SuperGrok device login saves a 0600 token file and notifies the provider to republish', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'supergrok-auth-'))
  const file = join(dir, 'xai.json')
  let changed = 0
  const oauth = {
    async login({ notify }) {
      notify({ type: 'device_code', userCode: 'ABCD-EFGH', verificationUri: 'https://auth.x.ai/device' })
      await new Promise((resolve) => setTimeout(resolve, 5))
      return { type: 'oauth', access: 'access-1', refresh: 'refresh-1', expires: Date.now() + 3600_000 }
    },
  }
  const coordinator = new SuperGrokLoginCoordinator({ file, oauth, onChanged: () => { changed += 1 } })
  const flow = await coordinator.beginLogin()
  assert.equal(flow.status, 'pending')
  assert.equal(flow.userCode, 'ABCD-EFGH')
  assert.equal(flow.url, 'https://auth.x.ai/device')
  await new Promise((resolve) => setTimeout(resolve, 30))
  const status = await coordinator.status()
  assert.equal(status.connected, true)
  assert.equal(changed, 1)
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).access, 'access-1')
  assert.equal(statSync(file).mode & 0o777, 0o600)
  const out = await coordinator.logout()
  assert.equal(out.connected, false)
  assert.equal(changed, 2)
  assert.equal(existsSync(file), false)
  rmSync(dir, { recursive: true, force: true })
})

test('cancelling a pending SuperGrok login clears the flow', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'supergrok-auth-cancel-'))
  const oauth = {
    login({ signal, notify }) {
      notify({ type: 'device_code', userCode: 'CODE', verificationUri: 'https://auth.x.ai/device' })
      return new Promise((_, reject) => { signal.addEventListener('abort', () => reject(new Error('cancelled'))) })
    },
  }
  const coordinator = new SuperGrokLoginCoordinator({ file: join(dir, 'xai.json'), oauth })
  const flow = await coordinator.beginLogin()
  assert.equal(flow.status, 'pending')
  const status = await coordinator.cancelLogin()
  assert.equal(status.connected, false)
  assert.equal(status.login, null)
  rmSync(dir, { recursive: true, force: true })
})
