import test from 'node:test'
import assert from 'node:assert/strict'
import {
  CLI_USER_AGENT, TIME_FIELD_TAIL, cliHeaders, isValidSessionId, newSessionId,
  phaseAge, projectHeaderValue, conversationSession, readSessionPhase,
} from '../lib/opencode/gateway.js'

test('gateway headers carry the whole v2 client fingerprint', () => {
  const headers = cliHeaders({ session: newSessionId('headers-test') })
  assert.equal(headers['user-agent'], CLI_USER_AGENT)
  assert.equal(headers['x-opencode-client'], 'cli')
  assert.equal(headers.authorization, 'Bearer public')
  // All four session headers must agree: the gate rejects the set without
  // x-opencode-session-id and reads the others as the same session.
  assert.equal(headers['x-opencode-session-id'], headers['x-opencode-session'])
  assert.equal(headers['x-session-affinity'], headers['x-opencode-session'])
  assert.equal(headers['x-session-id'], headers['x-opencode-session'])
  assert.match(headers['x-opencode-project'], /^[0-9a-f]{40}$/)
  assert.match(headers.traceparent, /^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/)
  assert.match(headers.b3, /^[0-9a-f]{32}-[0-9a-f]{16}-1-[0-9a-f]{16}$/)
  assert.equal(headers.accept, undefined)
})

test('a minted session id has the gate shape and a date inside the accepted window', () => {
  const session = newSessionId('session-shape-test')
  assert.ok(isValidSessionId(session))
  assert.match(session, /^ses_[0-9a-f]{12}[0-9A-Za-z]{14}$/)
  assert.match(session.slice(4, 16), TIME_FIELD_TAIL)
  const phase = readSessionPhase(session)
  assert.ok(phase !== null)
  // The phase is dated at most 30 days back, i.e. recent enough for the gate.
  assert.ok(phaseAge(phase) < 31 * 24 * 60 * 60 * 1000)
})

test('one conversation keeps one upstream session, and an official id passes through', () => {
  const first = conversationSession('conversation-a')
  assert.equal(conversationSession('conversation-a'), first)
  assert.notEqual(conversationSession('conversation-b'), first)
  const official = newSessionId('already-official')
  assert.ok(isValidSessionId(official))
  assert.equal(conversationSession(official), official)
})

test('a project signal that is not a commit id is hashed into 40 hex', () => {
  assert.equal(projectHeaderValue('global'), 'global')
  const commit = 'a'.repeat(40)
  assert.equal(projectHeaderValue(commit), commit)
  assert.match(projectHeaderValue('some-workspace'), /^[0-9a-f]{40}$/)
  assert.equal(projectHeaderValue('some-workspace'), projectHeaderValue('some-workspace'))
})