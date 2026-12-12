import { assert, test } from 'orca/testing'
import { buildBots, type BotData } from './bots'
import type { CliWorktree } from './model'

const NOW = 1_000_000_000

const home = (bot: string, agents: CliWorktree['agents']): CliWorktree => ({
  worktreeId: `folder:${bot}`,
  workspaceKind: 'folder-workspace',
  repo: 'Bots',
  bot,
  botHome: true,
  agents
})

test('a bot with an item in "Needs you" is one row that opens that item\'s chat', () => {
  const data: BotData[] = [
    {
      bot: { id: 'b1', name: 'Otto' },
      items: [
        {
          uid: 'u1',
          number: 33,
          title: 'Fix the open button',
          status: 'needs_you',
          chat: { id: 'chat-33' },
          question: { text: 'Fixed, **not committed**. Shall I open a PR?' },
          updatedAt: NOW - 60_000
        },
        { uid: 'u2', number: 34, title: 'Later', status: 'needs_you', chat: { id: 'chat-34' }, updatedAt: NOW - 1_000 },
        // Snoozed: it doesn't need you now.
        { uid: 'u3', number: 35, title: 'Snoozed', status: 'needs_you', snoozedUntil: NOW + 60_000, updatedAt: NOW - 90_000 }
      ]
    }
  ]
  const rows = buildBots(data, [home('Otto', [])], NOW)
  assert.deepEqual(
    rows.map((r) => [r.name, r.state, r.title, r.detail, r.chatId, r.workspaceId, r.needsYou, r.since]),
    [['Otto', 'waiting', '#33 Fix the open button', 'Fixed, not committed. Shall I open a PR?', 'chat-33', 'folder:Otto', 2, NOW - 60_000]]
  )
})

test('a chat asking for permission needs you before any item; headless workers are left to the sessions', () => {
  const data: BotData[] = [
    {
      bot: { id: 'b1', name: 'Assistant' },
      items: [{ uid: 'u1', number: 1, title: 'Plan the trip', status: 'needs_you', chat: { id: 'c-item' }, updatedAt: NOW - 5_000 }]
    }
  ]
  const cli = [
    home('Assistant', [
      {
        address: 'orca_session_id:c-ask',
        orcaSessionId: 'c-ask',
        state: 'blocked',
        stateStartedAt: NOW - 2_000,
        activity: { listed: true, title: 'Coffee machines' },
        lastAssistantMessage: 'May I run `curl`?'
      },
      // A worker Orca runs headless, blocked too: it already shows as a session.
      { address: 'orca_session_id:w', state: 'blocked', stateStartedAt: NOW - 1_000, structuredHostOwned: true, activity: { listed: true } },
      // Closed: Orca no longer lists it.
      { address: 'orca_session_id:old', state: 'waiting', stateStartedAt: NOW - 9_000, activity: { listed: false } }
    ])
  ]
  const [row] = buildBots(data, cli, NOW)
  assert.deepEqual(
    [row.state, row.title, row.detail, row.chatId, row.needsYou],
    ['blocked', 'Coffee machines', 'May I run curl?', 'c-ask', 2]
  )
})

test('a bot with a turn or a worker running is working; one with nothing going on is left out', () => {
  const data: BotData[] = [
    {
      bot: { id: 'b1', name: 'Otto' },
      items: [
        {
          uid: 'u1',
          number: 78,
          title: 'Rider mode phase 1',
          status: 'in_progress',
          chat: { id: 'c-78' },
          links: [{ kind: 'dispatch', state: 'working' }],
          updatedAt: NOW - 30_000
        },
        // In progress with its worker finished: nothing runs.
        { uid: 'u2', number: 79, title: 'Done worker', status: 'in_progress', links: [{ kind: 'dispatch', state: 'completed' }] }
      ]
    },
    {
      bot: { id: 'b2', name: 'X Radar' },
      items: []
    },
    { bot: { id: 'b3', name: 'Idle' }, items: [] }
  ]
  const cli = [
    home('Otto', [
      { address: 'orca_session_id:w78', state: 'working', stateStartedAt: NOW - 20_000, structuredHostOwned: true, activity: { listed: true } },
      { address: 'orca_session_id:done', state: 'done', stateStartedAt: NOW - 1_000, activity: { listed: true } }
    ]),
    home('X Radar', [
      { address: 'orca_session_id:r', orcaSessionId: 'r', state: 'working', stateStartedAt: NOW - 3_000, activity: { listed: true, title: 'Hourly round' } }
    ]),
    home('Idle', [{ address: 'orca_session_id:i', state: 'done', stateStartedAt: NOW - 1_000, activity: { listed: true } }])
  ]
  const rows = buildBots(data, cli, NOW)
  assert.deepEqual(
    rows.map((r) => [r.name, r.state, r.title, r.detail, r.chatId, r.running]),
    [
      ['X Radar', 'working', 'Hourly round', '1 chat answering', 'r', 1],
      ['Otto', 'working', '#78 Rider mode phase 1', '1 worker running', 'c-78', 1]
    ]
  )
})

test('bots that need you come before busy ones, the longest waiting first', () => {
  const item = (n: number, at: number) => ({ uid: `u${n}`, number: n, title: `T${n}`, status: 'needs_you', updatedAt: at })
  const data: BotData[] = [
    { bot: { id: 'a', name: 'A' }, items: [item(1, NOW - 1_000)] },
    { bot: { id: 'b', name: 'B' }, items: [item(2, NOW - 9_000)] },
    {
      bot: { id: 'c', name: 'C' },
      items: [{ uid: 'x', number: 3, title: 'Run', status: 'in_progress', links: [{ kind: 'dispatch', state: 'working' }], updatedAt: NOW }]
    }
  ]
  // Without `orca worktree ps` there is no home to open, only the items' chats (none here).
  const rows = buildBots(data, null, NOW)
  assert.deepEqual(
    rows.map((r) => [r.name, r.state, r.chatId, r.workspaceId]),
    [
      ['B', 'waiting', null, null],
      ['A', 'waiting', null, null],
      ['C', 'working', null, null]
    ]
  )
})
