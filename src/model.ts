// Pure logic: joins what the plugin API reports with what `orca worktree ps --json` adds
// (PRs, session titles, last messages), and sorts it into the panel's sections.
// No Orca calls here, so src/model.test.ts can feed it fixtures.
import { REMOTE_PREFIX, type AgentRow, type AgentState, type PrInfo, type RowState, type Snapshot, type WorktreeRow } from './protocol'
export { isRemoteWorkspace } from './protocol'

/** A `workspace.list` row with its `agents.list` answer. */
export type ApiWorkspace = {
  id: string
  kind: 'worktree' | 'folder'
  name: string
  project?: string | null
  branch: string | null
  status?: { state: string; lastActivityAt: number | null } | null
  agents: ApiAgent[]
}

export type ApiAgent = {
  terminalId: string | null
  title: string | null
  agent: string | null
  state: AgentState
  stateStartedAt: number
  sessionId?: string | null
  task?: { title: string } | null
}

/** The subset of one `orca worktree ps --json` worktree this panel reads. */
export type CliWorktree = {
  worktreeId: string
  displayName?: string
  /** The project's name; with `path`, `branch` and `workspaceKind`, used to build a paired server's workspaces. */
  repo?: string | null
  path?: string | null
  branch?: string | null
  workspaceKind?: string | null
  isArchived?: boolean
  /** Set on an Orca Bot's home folder: the bot's name. */
  bot?: string | null
  botHome?: boolean
  status?: string | null
  identity?: { key?: string } | null
  linkedPR?: {
    number: number
    /** A paired server can link a PR by number alone: `{ number, state: "unknown" }`. */
    state?: string | null
    title?: string | null
    url?: string | null
    checksStatus?: string | null
    checksSummary?: { passed?: number; total?: number } | null
  } | null
  lastActivityAt?: number | null
  agents?: CliAgent[]
}

export type CliAgent = {
  address?: string
  state?: string
  agentType?: string | null
  displayName?: string | null
  stateStartedAt?: number
  conversationName?: string | null
  taskTitle?: string | null
  lastAssistantMessage?: string | null
  toolName?: string | null
  toolInput?: string | null
  /** The agent's own turn. Orca keeps `state` at "working" while it watches a background task, even one that has ended. */
  mainAgent?: { state?: string; stateStartedAt?: number } | null
  /** Subagents the session launched. While one works, the session is still working, whatever its own turn says. */
  subagents?: { state?: string; description?: string | null; agentType?: string | null }[] | null
  /** True while Orca itself runs a headless session (a dispatched worker): it is alive with no terminal. */
  structuredHostOwned?: boolean
  /** How Orca's own activity list shows the session; `listed: false` keeps it out of that list. */
  activity?: { listed?: boolean; title?: string | null } | null
  /** The session's own id; a bot chat's id is its session's. */
  orcaSessionId?: string | null
}

const MESSAGE_MAX = 140
const ACTIVITY_MAX = 60
/** API and CLI stamps of the same state can differ by a few ms. */
const SAME_STATE_MS = 2000

/**
 * One session from `orca agent list --json`: a chat Orca runs, with no terminal of its own.
 * The plugin API's `agents.list` leaves these out (it reports terminals, and a chat has none),
 * so they are read with the CLI.
 */
export type CliSession = {
  orcaSessionId: string
  /** `chat` for a conversation, `terminal` for an agent running in a terminal. */
  kind?: string | null
  agent?: string | null
  state?: string | null
  title?: string | null
  lastAssistantMessage?: string | null
  /** The workspace's name, as Orca knows it. */
  workspace?: string | null
  /** The project's name. */
  repo?: string | null
  /** The worktree the session runs in; `botHome` workspaces are the bots' own, shown as bots. */
  worktreeId?: string | null
  updatedAt?: number | null
}

/** What a session's state means to the panel. */
const SESSION_STATES: Record<string, RowState> = {
  working: 'working',
  blocked: 'blocked',
  waiting: 'waiting',
  done: 'done'
}

/**
 * Orca's chat sessions, as rows for the panel. A chat has no terminal, so the API leaves it out;
 * `orca agent list` names it, its state and its last answer.
 *
 * `known` holds the sessions the API path already showed (by Orca session id), so a chat that is
 * also a live worker is not counted twice.
 */
export function chatRows(
  sessions: CliSession[],
  workspaces: ApiWorkspace[],
  known: Set<string>,
  now: number
): AgentRow[] {
  const rows: AgentRow[] = []
  for (const s of sessions) {
    if (!s.orcaSessionId || s.kind !== 'chat') continue
    if (known.has(s.orcaSessionId)) continue
    const ws = workspaces.find((w) => w.name === s.workspace)
    const project = ws?.project ?? s.repo ?? s.workspace ?? 'Orca'
    rows.push({
      key: `chat|${s.orcaSessionId}`,
      state: SESSION_STATES[s.state ?? ''] ?? 'idle',
      since: s.updatedAt ?? now,
      project,
      workspace: ws?.name ?? s.workspace ?? project,
      workspaceId: ws?.id ?? '',
      title: cleanTitle(s.title) ?? s.agent ?? 'Agent',
      lastMessage: flatten(s.lastAssistantMessage),
      activity: null,
      terminalId: null,
      sessionId: s.orcaSessionId,
      headless: false,
      chat: true
    })
  }
  return rows
}

/** One readable line from an agent's markdown answer. */
export function flatten(text: string | null | undefined, max = MESSAGE_MAX): string | null {
  if (!text) return null
  const line = text
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/^\s*\|.*\|\s*$/gm, ' ') // table rows
    .replace(/^\s*#+\s*/gm, '')
    .replace(/\*\*|__|`/g, '')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/^\s*[-*]\s+/gm, '')
    .replace(/\s+/g, ' ')
    .trim()
  if (!line) return null
  return line.length > max ? `${line.slice(0, max - 1).trimEnd()}…` : line
}

function cliWorktreeFor(ws: ApiWorkspace, cli: CliWorktree[]): CliWorktree | undefined {
  // Git worktrees: the API id is `identity:<identity.key>`.
  const byKey = cli.find((c) => c.identity?.key && `identity:${c.identity.key}` === ws.id)
  if (byKey) return byKey
  // Folders share `<projectId>::<path>` when several point at one path; the name tells them apart.
  const sameId = cli.filter((c) => c.worktreeId === ws.id)
  return sameId.find((c) => c.displayName === ws.name) ?? (sameId.length === 1 ? sameId[0] : undefined)
}

function matchAgent(agent: ApiAgent, pool: CliAgent[]): CliAgent | undefined {
  for (const id of [agent.terminalId, agent.sessionId]) {
    const exact = id ? pool.find((c) => c.address === id) : undefined
    if (exact) return exact
  }
  let best: CliAgent | undefined
  let bestDelta = SAME_STATE_MS
  for (const c of pool) {
    if (c.state !== agent.state || typeof c.stateStartedAt !== 'number') continue
    const delta = Math.abs(c.stateStartedAt - agent.stateStartedAt)
    if (delta <= bestDelta) {
      best = c
      bestDelta = delta
    }
  }
  return best
}

/** A main-agent state that means its turn is over: it finished, asks, or waits for a permission. */
function isSettled(state: string | undefined): state is 'done' | 'waiting' | 'blocked' {
  return state === 'done' || state === 'waiting' || state === 'blocked'
}

/** The first subagent still working, if any. */
function workingSubagent(cli: CliAgent | undefined) {
  return cli?.subagents?.find((s) => s.state === 'working')
}

function prInfo(pr: CliWorktree['linkedPR']): PrInfo | null {
  if (!pr) return null
  const checks = pr.checksStatus
  return {
    number: pr.number,
    // Every field must be JSON: an `undefined` title made the whole snapshot fail to reach the panel.
    state: pr.state ?? 'unknown',
    title: pr.title || `#${pr.number}`,
    url: pr.url && /^https?:\/\//.test(pr.url) ? pr.url : null,
    checks:
      checks === 'success' || checks === 'failure' || checks === 'pending' || checks === 'neutral'
        ? checks
        : null,
    passed: pr.checksSummary?.passed ?? 0,
    total: pr.checksSummary?.total ?? 0
  }
}

function activityOf(cli: CliAgent | undefined): string | null {
  const sub = workingSubagent(cli)
  if (sub) {
    const what = flatten(sub.description ?? sub.agentType, ACTIVITY_MAX)
    return what ? `Subagent · ${what}` : 'Subagent'
  }
  if (!cli?.toolName) return null
  const input = flatten(cli.toolInput, ACTIVITY_MAX)
  return input ? `${cli.toolName} · ${input}` : cli.toolName
}

/** Session titles can carry Claude's internal markup (`<local-command-caveat>…`): drop it. */
export function cleanTitle(title: string | null | undefined): string | null {
  if (!title) return null
  const text = title
    .replace(/<([a-z-]+)>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<\/?[a-z-]+>/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  return text || null
}

const isTerminal = (id: string | null | undefined): id is string => !!id && id.startsWith('term_')

/**
 * A headless session Orca runs itself, such as a worker Otto dispatched: no terminal, its address is
 * `orca_session_id:…`. Only while Orca still owns it and lists it; finished ones linger in the CLI.
 */
const isLiveHeadless = (c: CliAgent | undefined): c is CliAgent & { address: string } =>
  !!c?.address?.startsWith('orca_session_id:') && c.structuredHostOwned === true && c.activity?.listed !== false

export function buildSnapshot(
  workspaces: ApiWorkspace[],
  cli: CliWorktree[] | null,
  now: number,
  enrichmentError: string | null = null
): Snapshot {
  const waiting: AgentRow[] = []
  const working: AgentRow[] = []
  const worktrees: WorktreeRow[] = []

  for (const ws of workspaces) {
    const cw = cli ? cliWorktreeFor(ws, cli) : undefined
    const pool = [...(cw?.agents ?? [])]
    const project = ws.project ?? cw?.displayName ?? ws.name
    let agentsWaiting = 0
    let agentsWorking = 0

    ws.agents.forEach((agent, index) => {
      const match = matchAgent(agent, pool)
      if (match) pool.splice(pool.indexOf(match), 1)
      // The API sometimes loses the terminal of a pane that is still open; the CLI keeps it.
      const terminalId = isTerminal(agent.terminalId)
        ? agent.terminalId
        : isTerminal(match?.address)
          ? match.address
          : null
      // With neither an open terminal nor a live headless session, it is closed: nobody is waiting there.
      const headless = !terminalId && isLiveHeadless(match)
      const sessionId = terminalId ?? (headless ? match.address : null)
      if (!sessionId) return
      const genericTitle = !agent.title || agent.title === 'Claude Code' || agent.title === agent.agent
      const title =
        agent.task?.title ??
        cleanTitle(match?.taskTitle) ??
        cleanTitle(match?.conversationName) ??
        (genericTitle ? null : agent.title) ??
        agent.title ??
        agent.agent ??
        'Agente'
      // Orca keeps "working" while it watches a background task (`workingMode: "monitoring"`), even
      // one that never ends, such as an artifact watch. The agent's own turn says what it is doing:
      // done, asking, or waiting for a permission. A subagent still working keeps it working.
      const main = match?.mainAgent
      const settled =
        agent.state === 'working' &&
        !!cw &&
        match?.state === 'working' &&
        isSettled(main?.state) &&
        !workingSubagent(match)
          ? { state: main.state, since: main.stateStartedAt }
          : null
      // The API can also keep "working" after a session is cut off (Esc, Ctrl-C, a crash). When the
      // CLI answered for this workspace and does not see it working, it is idle at its prompt.
      const stale = agent.state === 'working' && !!cw && match?.state !== 'working'
      const row: AgentRow = {
        key: `${ws.id}|${ws.name}|${sessionId}|${index}`,
        state: settled ? settled.state : stale ? 'idle' : agent.state,
        since: settled?.since ?? agent.stateStartedAt,
        project,
        workspace: ws.name,
        workspaceId: ws.id,
        title,
        lastMessage: flatten(match?.lastAssistantMessage),
        activity: agent.state === 'working' && !stale && !settled ? activityOf(match) : null,
        terminalId,
        sessionId,
        headless
      }
      if (row.state === 'working') {
        agentsWorking++
        working.push(row)
      } else {
        agentsWaiting++
        waiting.push(row)
      }
    })

    worktrees.push({
      key: `${ws.id}|${ws.name}`,
      workspaceId: ws.id,
      project,
      name: ws.name,
      branch: ws.branch ? ws.branch.replace(/^refs\/heads\//, '') : null,
      kind: ws.kind,
      pr: prInfo(cw?.linkedPR),
      lastActivityAt: ws.status?.lastActivityAt ?? cw?.lastActivityAt ?? null,
      agentsWaiting,
      agentsWorking
    })
  }

  // Longest wait first.
  waiting.sort((a, b) => a.since - b.since)
  // Most recently started first.
  working.sort((a, b) => b.since - a.since)
  worktrees.sort((a, b) => (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0))

  return { generatedAt: now, waiting, working, worktrees, bots: [], enrichmentError, remoteIssues: [] }
}

/** A paired Orca server, from `orca environment list --json`. */
export type CliEnvironment = { id: string; name: string }

const AGENT_STATES: readonly string[] = ['working', 'blocked', 'waiting', 'done'] satisfies AgentState[]

/**
 * A paired server's workspaces, built from its `orca worktree ps --environment <id> --json` rows:
 * the plugin API only lists this machine's. Its projects are named `repo @ server`.
 */
export function workspacesFromCli(rows: CliWorktree[], server: string): ApiWorkspace[] {
  return rows
    .filter((r) => !r.isArchived)
    .map((r) => {
      const name = r.displayName || r.path?.split('/').filter(Boolean).pop() || r.worktreeId
      return {
        // The id `cliWorktreeFor` finds this row by again.
        id: r.identity?.key ? `identity:${r.identity.key}` : r.worktreeId,
        kind: r.workspaceKind === 'folder-workspace' ? 'folder' : 'worktree',
        name,
        project: `${r.repo || name} @ ${server}`,
        branch: r.branch || null,
        status: { state: r.status ?? 'inactive', lastActivityAt: r.lastActivityAt ?? null },
        // No API behind it: an agent Orca no longer lists there is closed.
        agents: (r.agents ?? [])
          .filter((a) => a.activity?.listed !== false && !!a.state && AGENT_STATES.includes(a.state))
          .map((a) => ({
            terminalId: isTerminal(a.address) ? a.address : null,
            sessionId: a.address ?? null,
            title: a.displayName ?? null,
            agent: a.agentType ?? null,
            state: a.state as AgentState,
            stateStartedAt: a.stateStartedAt ?? 0
          }))
      } satisfies ApiWorkspace
    })
}


/** The snapshot of one paired server, its ids made its own and its rows marked with the server's name. */
export function remoteSnapshot(env: CliEnvironment, rows: CliWorktree[], now: number): Snapshot {
  const snap = buildSnapshot(workspacesFromCli(rows, env.name), rows, now)
  const own = (id: string) => `${REMOTE_PREFIX}${env.id}:${id}`
  // A remote terminal can't be focused from this window.
  const agent = (a: AgentRow): AgentRow => ({ ...a, key: own(a.key), workspaceId: own(a.workspaceId), terminalId: null, host: env.name })
  return {
    ...snap,
    waiting: snap.waiting.map(agent),
    working: snap.working.map(agent),
    worktrees: snap.worktrees.map((w) => ({ ...w, key: own(w.key), workspaceId: own(w.workspaceId), host: env.name }))
  }
}

/** This machine's snapshot plus the paired servers', sorted as one. */
export function mergeSnapshots(local: Snapshot, remotes: Snapshot[]): Snapshot {
  const all = [local, ...remotes]
  return {
    ...local,
    waiting: all.flatMap((s) => s.waiting).sort((a, b) => a.since - b.since),
    working: all.flatMap((s) => s.working).sort((a, b) => b.since - a.since),
    worktrees: all.flatMap((s) => s.worktrees).sort((a, b) => (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0)),
    remoteIssues: all.flatMap((s) => s.remoteIssues ?? [])
  }
}
