import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { CredentialStore, readCliAccounts } from '../lib/opencode/credentials.js'

function credential(email, accountId, access, expires) {
  return JSON.stringify({
    type: 'oauth', methodID: 'device', access, refresh: 'refresh-' + access, expires,
    metadata: { server: 'https://opencode.ai/console', accountID: accountId, email, orgName: 'Default' },
  })
}

test('OpenCode lists distinct CLI accounts, dedupes rows, and keeps an explicit plugin selection', async () => {
  const root = mkdtempSync(join(tmpdir(), 'opencode-accounts-'))
  try {
    const xdg = join(root, 'xdg')
    const env = { XDG_DATA_HOME: xdg }
    const home = join(root, 'home')
    mkdirSync(home, { recursive: true })
    const dbPath = join(xdg, 'opencode', 'opencode.db')
    mkdirSync(dirname(dbPath), { recursive: true })
    const database = new DatabaseSync(dbPath)
    database.exec('create table credential (id text, integration_id text, label text, value text, active integer, time_updated integer)')
    const insert = database.prepare('insert into credential values (?, ?, ?, ?, ?, ?)')
    const now = Date.now()
    insert.run('row-a-old', 'opencode', 'Default', credential('a@example.com', 'user_a', 'a-inactive', now + 1_000_000), 0, 10)
    insert.run('row-a', 'opencode', 'Default', credential('a@example.com', 'user_a', 'a-active', now + 1_000_000), 1, 20)
    insert.run('row-b', 'opencode', 'Default', credential('b@example.com', 'user_b', 'b-expired', now - 1_000), 0, 30)
    database.close()

    const listed = await readCliAccounts({ env, home })
    assert.equal(listed.length, 2)
    assert.equal(listed.find((account) => account.id === 'user_a').access, 'a-active')
    assert.equal(listed.find((account) => account.id === 'user_a').cliActive, true)
    assert.equal(listed.find((account) => account.id === 'user_b').email, 'b@example.com')

    const stateDir = join(root, 'plugin-state')
    let refreshes = 0
    const store = new CredentialStore({
      dataDir: stateDir, env, home, log: () => {},
      fetchImpl: async (url, init) => {
        refreshes += 1
        assert.equal(url, 'https://opencode.ai/console/auth/device/token')
        assert.equal(JSON.parse(init.body).refresh_token, 'refresh-b-expired')
        return { ok: true, status: 200, json: async () => ({ access: 'b-refreshed', refresh: 'refresh-b-new', expires_in: 3600 }) }
      },
    })
    assert.deepEqual((await store.listAccounts()).map((account) => [account.id, account.active]), [['user_a', true], ['user_b', false]])
    await store.selectAccount('user_b')
    assert.deepEqual((await store.listAccounts()).map((account) => [account.id, account.active]), [['user_a', false], ['user_b', true]])
    const chosen = await store.current()
    assert.equal(refreshes, 1)
    assert.equal(chosen.accountId, 'user_b')
    assert.equal(chosen.access, 'b-refreshed')
    const stateFile = join(stateDir, 'opencode-tokens.json')
    const afterRefresh = JSON.parse(readFileSync(stateFile, 'utf8'))
    assert.equal(afterRefresh.activeAccountId, 'user_b')
    assert.equal(afterRefresh.tokens.user_b.access, 'b-refreshed')

    await store.selectAccount('user_a')
    const switched = await store.current()
    assert.equal(switched.accountId, 'user_a')
    assert.equal(switched.access, 'a-active')
    assert.equal(JSON.parse(readFileSync(stateFile, 'utf8')).tokens.user_b.access, 'b-refreshed')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('switching OpenCode accounts during a token refresh does not reuse or cache the old account token', async () => {
  const root = mkdtempSync(join(tmpdir(), 'opencode-switch-refresh-'))
  try {
    const env = { XDG_DATA_HOME: join(root, 'xdg') }
    const home = join(root, 'home')
    mkdirSync(home, { recursive: true })
    const dbPath = join(env.XDG_DATA_HOME, 'opencode', 'opencode.db')
    mkdirSync(dirname(dbPath), { recursive: true })
    const database = new DatabaseSync(dbPath)
    database.exec('create table credential (id text, integration_id text, label text, value text, active integer, time_updated integer)')
    const insert = database.prepare('insert into credential values (?, ?, ?, ?, ?, ?)')
    const now = Date.now()
    insert.run('row-a', 'opencode', 'Default', credential('a@example.com', 'user_a', 'a-old', now - 1000), 1, 10)
    insert.run('row-b', 'opencode', 'Default', credential('b@example.com', 'user_b', 'b-old', now - 1000), 0, 20)
    database.close()

    let resolveFirstRefresh
    const firstRefreshStarted = new Promise((resolve) => { resolveFirstRefresh = resolve })
    let releaseFirstRefresh
    const calls = []
    const store = new CredentialStore({
      dataDir: join(root, 'state'), env, home, log: () => {},
      fetchImpl: async (url, init) => {
        const body = JSON.parse(init.body)
        calls.push(body.refresh_token)
        if (body.refresh_token === 'refresh-a-old') {
          resolveFirstRefresh()
          await new Promise((resolve) => { releaseFirstRefresh = resolve })
          return { ok: true, status: 200, json: async () => ({ access: 'a-refreshed', refresh: 'refresh-a-new', expires_in: 3600 }) }
        }
        return { ok: true, status: 200, json: async () => ({ access: 'b-refreshed', refresh: 'refresh-b-new', expires_in: 3600 }) }
      },
    })

    const first = store.current()
    await firstRefreshStarted
    await store.selectAccount('user_b')
    const second = store.current()
    await new Promise((resolve) => setTimeout(resolve, 20))
    releaseFirstRefresh()
    const [firstResult, secondResult] = await Promise.all([first, second])
    assert.equal(firstResult.accountId, 'user_a')
    assert.equal(firstResult.access, 'a-refreshed')
    assert.equal(secondResult.accountId, 'user_b')
    assert.equal(secondResult.access, 'b-refreshed')
    assert.deepEqual(calls, ['refresh-a-old', 'refresh-b-old'])
    const afterSwitch = await store.current()
    assert.equal(afterSwitch.accountId, 'user_b')
    assert.equal(afterSwitch.access, 'b-refreshed')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
