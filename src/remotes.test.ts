import { assert, test } from 'orca/testing'
import {
  createRemoteProbe,
  failingRemotes,
  isGoneError,
  noteFailure,
  noteSuccess,
  type RemoteHealth
} from './remotes'

const env = { id: 'env-1', name: 'colima' }
const health = new Map<string, RemoteHealth>()

test('the first failure is written about, the next ones are not', () => {
  const h = new Map<string, RemoteHealth>()
  const first = noteFailure(h, env, 'Could not connect to the remote Orca runtime.', 1000)
  assert.equal(first.log, 'first')
  assert.equal(first.issue.failures, 1)
  assert.equal(first.issue.since, 1000)
  // The next rounds are quiet: the same line every few seconds is what made the log unreadable.
  assert.equal(noteFailure(h, env, 'Could not connect to the remote Orca runtime.', 2000).log, null)
  assert.equal(noteFailure(h, env, 'Could not connect to the remote Orca runtime.', 3000).log, null)
  assert.equal(h.get('env-1')?.failures, 3)
})

test('a failure is written about again once the throttle has passed', () => {
  const h = new Map<string, RemoteHealth>()
  noteFailure(h, env, 'boom', 1000)
  assert.equal(noteFailure(h, env, 'boom', 1000 + 60_000).log, null)
  const later = noteFailure(h, env, 'boom', 1000 + 5 * 60_000)
  assert.equal(later.log, 'repeat')
  assert.equal(later.issue.failures, 3)
})

test('a server that answers again is no longer reported as down', () => {
  const h = new Map<string, RemoteHealth>()
  noteFailure(h, env, 'boom', 1000)
  assert.equal(failingRemotes(h).length, 1)
  assert.equal(noteSuccess(h, 'env-1'), true)
  assert.deepEqual(failingRemotes(h), [])
  // And a second answer is not news.
  assert.equal(noteSuccess(h, 'env-1'), false)
})

test('the servers that are down are the ones the panel is told about', () => {
  const h = new Map<string, RemoteHealth>()
  noteFailure(h, { id: 'a', name: 'alpha' }, 'down', 5000)
  noteFailure(h, { id: 'b', name: 'beta' }, 'down', 1000)
  assert.deepEqual(
    failingRemotes(h).map((r) => [r.name, r.since]),
    [
      ['beta', 1000],
      ['alpha', 5000]
    ]
  )
})

test('a server Orca does not know any more is recognised', () => {
  assert.equal(isGoneError('Unknown environment: env-1'), true)
  assert.equal(isGoneError('environment env-1 is not paired'), true)
  assert.equal(isGoneError('Could not connect to the remote Orca runtime.'), false)
  assert.equal(isGoneError('Command failed: spawn orca ENOENT'), false)
})

test('the probe writes about a server that stops answering, once', async () => {
  const lines: string[] = []
  const probe = createRemoteProbe((m) => lines.push(m))
  probe.sync([{ id: 'env-1', name: 'colima' }])
  const broken = async (): Promise<{ worktrees?: unknown[] }> => {
    throw new Error('Could not connect to the remote Orca runtime.')
  }
  assert.equal(await probe.probe({ id: 'env-1', name: 'colima' }, broken), null)
  assert.equal(await probe.probe({ id: 'env-1', name: 'colima' }, broken), null)
  assert.equal(await probe.probe({ id: 'env-1', name: 'colima' }, broken), null)
  assert.equal(lines.length, 1)
  assert.ok(lines[0].includes('colima'))
  assert.ok(lines[0].includes('not answering'))
  // The panel is told, so it can say whose sessions are missing.
  assert.deepEqual(probe.issues().map((r) => r.name), ['colima'])
})

test('the probe says when a server answers again', async () => {
  const lines: string[] = []
  const probe = createRemoteProbe((m) => lines.push(m))
  probe.sync([{ id: 'env-1', name: 'colima' }])
  const broken = async (): Promise<{ worktrees?: unknown[] }> => {
    throw new Error('down')
  }
  await probe.probe({ id: 'env-1', name: 'colima' }, broken)
  const answer = await probe.probe({ id: 'env-1', name: 'colima' }, async () => ({ worktrees: [1] }))
  assert.deepEqual(answer, { worktrees: [1] })
  assert.equal(lines.length, 2)
  assert.ok(lines[1].includes('is back'))
  assert.deepEqual(probe.issues(), [])
})

test('a pairing that was removed is forgotten, not asked for again', async () => {
  const lines: string[] = []
  const probe = createRemoteProbe((m) => lines.push(m))
  probe.sync([{ id: 'env-1', name: 'colima' }])
  const broken = async (): Promise<{ worktrees?: unknown[] }> => {
    throw new Error('down')
  }
  await probe.probe({ id: 'env-1', name: 'colima' }, broken)
  assert.equal(probe.issues().length, 1)
  // Orca does not list it any more: it is gone, and the panel stops saying it is down.
  probe.sync([])
  assert.deepEqual(probe.issues(), [])
  assert.ok(lines.some((l) => l.includes('not paired any more')))
})

test('a server Orca does not know is not asked for again', async () => {
  const lines: string[] = []
  const probe = createRemoteProbe((m) => lines.push(m))
  probe.sync([{ id: 'env-1', name: 'colima' }])
  const gone = async (): Promise<{ worktrees?: unknown[] }> => {
    throw new Error('Unknown environment: env-1')
  }
  await probe.probe({ id: 'env-1', name: 'colima' }, gone)
  assert.deepEqual(probe.issues(), [])
  assert.ok(probe.forgotten.has('env-1'))
  // Asking again does not write about it again.
  const before = lines.length
  await probe.probe({ id: 'env-1', name: 'colima' }, gone)
  assert.equal(lines.length, before)
})
