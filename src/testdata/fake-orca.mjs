#!/usr/bin/env node
// A stand-in for the `orca` CLI in src/worker.test.ts: one paired server that answers,
// one that fails and one too slow to wait for, and one bot with an item that needs you.
const args = process.argv.slice(2).join(' ')
const ok = (result) => console.log(JSON.stringify({ ok: true, result }))

if (args === 'worktree ps --json') {
  ok({ worktrees: [] })
} else if (args === 'environment list --json') {
  ok({
    environments: [
      { id: 'env-up', name: 'colima' },
      { id: 'env-down', name: 'broken' },
      { id: 'env-slow', name: 'slow' }
    ]
  })
} else if (args === 'worktree ps --environment env-up --json') {
  ok({
    worktrees: [
      {
        worktreeId: 'repo1::/srv/api-fix',
        identity: { key: 'wt2:host:abc' },
        repo: 'api',
        displayName: 'api-fix',
        branch: 'fix/thing',
        lastActivityAt: 10,
        linkedPR: { number: 4, state: 'unknown' },
        agents: [
          { address: 'term_r1', state: 'working', stateStartedAt: 5, agentType: 'claude', taskTitle: 'Fix the thing', activity: { listed: true } }
        ]
      }
    ]
  })
} else if (args === 'agent list --json') {
  ok({
    agents: [
      {
        orcaSessionId: 'chat-1',
        kind: 'chat',
        agent: 'claude',
        state: 'waiting',
        title: 'Review the PR',
        lastAssistantMessage: 'Shall I open it?',
        workspace: 'menu-top',
        repo: 'storefront',
        updatedAt: 11
      }
    ]
  })
} else if (args === 'bot list --json') {
  ok({ bots: [{ id: 'b1', name: 'Otto' }], unreachable: [] })
} else if (args === 'bot item list --bot Otto --status needs_you,in_progress --limit 100 --json') {
  ok({
    items: [
      { uid: 'u1', number: 33, title: 'Fix the button', status: 'needs_you', chat: { id: 'chat-33' }, question: { text: 'Open a PR?' }, updatedAt: 7 }
    ]
  })
} else if (args === 'bot chats open chat-33 --bot Otto --focus --json') {
  ok({ bot: 'Otto', chatId: 'chat-33', focused: true })
} else if (args === 'worktree ps --environment env-slow --json') {
  setTimeout(() => ok({ worktrees: [] }), 5000)
} else {
  console.log(JSON.stringify({ ok: false, error: { message: `unreachable: ${args}` } }))
}
