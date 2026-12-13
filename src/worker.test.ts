import { assert, hostError, mockHost, mountWorker, test } from 'orca/testing'
import { fileURLToPath } from 'node:url'
import * as main from './worker'

// Keep the test away from the real `orca` CLI: enrichment fails and the API data still shows.
;(globalThis as unknown as { process: { env: Record<string, string> } }).process.env.PIT_WALL_ORCA_BIN =
  '/nonexistent/orca'

/**
 * The fake CLI is a Node script. Windows cannot exec a `.mjs` file directly, and Node refuses to
 * spawn a `.cmd` without a shell, so the CLI is run as `node <script>`: the worker takes the
 * arguments to place before the command from `PIT_WALL_ORCA_ARGS`.
 */
function useFakeCli(): void {
  const env = (globalThis as unknown as { process: { env: Record<string, string> } }).process.env
  env.PIT_WALL_ORCA_BIN = (globalThis as unknown as { process: { execPath: string } }).process.execPath
  env.PIT_WALL_ORCA_ARGS = fileURLToPath(new URL('./testdata/fake-orca.mjs', import.meta.url))
}

const workspaces = {
  workspaces: [
    {
      id: 'identity:wt2:local:aaa',
      kind: 'worktree',
      name: 'menu-top',
      project: 'storefront',
      projectId: 'p1',
      path: '/w/menu-top',
      branch: 'feature/menu-top',
      hostId: 'local',
      status: { state: 'active', unread: false, terminalCount: 1, lastActivityAt: 5 }
    }
  ],
  truncated: false
}

const agents = {
  agents: [
    { terminalId: 'term_1', title: 'Tarea', agent: 'claude', state: 'blocked', stateStartedAt: 1 }
  ]
}

test('snapshot reads workspaces and their agents through the API', async () => {
  const host = mockHost({ results: { 'workspace.list': workspaces, 'agents.list': agents } })
  const worker = await mountWorker(main, { host })
  const snap = await worker.request('snapshot')
  assert.deepEqual(
    snap.waiting.map((a) => [a.project, a.workspace, a.title, a.state, a.terminalId]),
    [['storefront', 'menu-top', 'Tarea', 'blocked', 'term_1']]
  )
  assert.equal(snap.worktrees.length, 1)
  assert.ok(snap.enrichmentError)
  assert.deepEqual(host.callsOf('workspace.list')[0], { includeStatus: true })
  assert.deepEqual(host.callsOf('agents.list')[0], { workspaceId: 'identity:wt2:local:aaa' })
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('open focuses the terminal when there is one', async () => {
  const host = mockHost({ results: { 'terminal.focus': { focused: true } } })
  const worker = await mountWorker(main, { host })
  await worker.request('open', { workspaceId: 'w1', terminalId: 'term_1' })
  assert.equal(host.callsOf('terminal.focus').length, 1)
  assert.equal(host.callsOf('workspace.open').length, 0)
  await worker.deactivate()
})

test('open falls back to the workspace when the terminal is gone', async () => {
  const host = mockHost({
    results: { 'terminal.focus': hostError('action_failed'), 'workspace.open': { opened: true } }
  })
  const worker = await mountWorker(main, { host })
  await worker.request('open', { workspaceId: 'w1', terminalId: 'term_x' })
  assert.deepEqual(host.callsOf('workspace.open')[0], { workspaceId: 'w1' })
  await worker.deactivate()
})

test('open shows the workspace of a headless worker, which has no terminal', async () => {
  const host = mockHost({ results: { 'workspace.open': { opened: true } } })
  const worker = await mountWorker(main, { host })
  await worker.request('open', { workspaceId: 'w1' })
  assert.equal(host.callsOf('terminal.focus').length, 0)
  assert.deepEqual(host.callsOf('workspace.open')[0], { workspaceId: 'w1' })
  await worker.deactivate()
})

test('snapshot adds the paired servers that answer and skips the ones that fail or are slow', async () => {
  const env = (globalThis as unknown as { process: { env: Record<string, string> } }).process.env
  const before = env.PIT_WALL_ORCA_BIN
  const beforeArgs = env.PIT_WALL_ORCA_ARGS
  useFakeCli()
  env.PIT_WALL_REMOTE_TIMEOUT_MS = '1000'
  try {
    const host = mockHost({ results: { 'workspace.list': workspaces, 'agents.list': agents, 'workspace.open': { opened: true } } })
    const worker = await mountWorker(main, { host })
    const started = Date.now()
    const snap = await worker.request('snapshot')
    assert.ok(Date.now() - started < 4000, 'a slow server does not hold up the snapshot')
    // Survives the trip to the panel: a PR linked by number alone has no `undefined` fields.
    assert.deepEqual(JSON.parse(JSON.stringify(snap)), snap)
    assert.deepEqual(
      snap.working.map((a) => [a.project, a.workspace, a.title, a.host, a.terminalId]),
      [['api @ colima', 'api-fix', 'Fix the thing', 'colima', null]]
    )
    // A chat session has no terminal, so the API leaves it out: it comes from `orca agent list`.
    const chat = snap.waiting.find((a) => a.chat === true)
    assert.deepEqual(
      chat ? [chat.title, chat.state, chat.project, chat.workspace, chat.terminalId, chat.lastMessage] : null,
      ['Review the PR', 'waiting', 'storefront', 'menu-top', null, 'Shall I open it?']
    )
    const remote = snap.worktrees.find((w) => w.host === 'colima')
    assert.equal(remote?.pr?.title, '#4')
    assert.equal(snap.worktrees.length, 2)
    assert.equal(snap.enrichmentError, null)
    // Orca can't show a paired server's workspace here yet: open does nothing.
    const answer = await worker.request('open', { workspaceId: snap.working[0].workspaceId })
    assert.deepEqual(answer, { ok: false })
    assert.equal(host.callsOf('workspace.open').length, 0)
    await worker.deactivate()
  } finally {
    env.PIT_WALL_ORCA_BIN = before
    if (beforeArgs === undefined) delete env.PIT_WALL_ORCA_ARGS
    else env.PIT_WALL_ORCA_ARGS = beforeArgs
    delete env.PIT_WALL_REMOTE_TIMEOUT_MS
  }
})

test('snapshot lists the bots that need you, and openBot opens the bot\'s chat', async () => {
  const env = (globalThis as unknown as { process: { env: Record<string, string> } }).process.env
  const before = env.PIT_WALL_ORCA_BIN
  const beforeArgs = env.PIT_WALL_ORCA_ARGS
  useFakeCli()
  try {
    const host = mockHost({ results: { 'workspace.list': workspaces, 'agents.list': agents, 'workspace.open': { opened: true } } })
    const worker = await mountWorker(main, { host })
    const snap = await worker.request('snapshot')
    assert.deepEqual(
      snap.bots.map((b) => [b.name, b.state, b.title, b.detail, b.chatId]),
      [['Otto', 'waiting', '#33 Fix the button', 'Open a PR?', 'chat-33']]
    )
    assert.deepEqual(await worker.request('openBot', { bot: 'Otto', chatId: 'chat-33', workspaceId: 'folder:otto' }), { ok: true })
    assert.deepEqual(host.callsOf('workspace.open')[0], { workspaceId: 'folder:otto' })
    // A chat Orca can't open, with no home to fall back on, says so.
    assert.deepEqual(await worker.request('openBot', { bot: 'Otto', chatId: 'gone' }), { ok: false })
    await worker.deactivate()
  } finally {
    env.PIT_WALL_ORCA_BIN = before
    if (beforeArgs === undefined) delete env.PIT_WALL_ORCA_ARGS
    else env.PIT_WALL_ORCA_ARGS = beforeArgs
  }
})

test('snapshot still answers when bots can\'t be read', async () => {
  const host = mockHost({ results: { 'workspace.list': workspaces, 'agents.list': agents } })
  const worker = await mountWorker(main, { host })
  const snap = await worker.request('snapshot')
  assert.deepEqual(snap.bots, [])
  await worker.deactivate()
})
