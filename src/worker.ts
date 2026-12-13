// Pit Wall's worker. Read-only: it reads workspaces and agents through the plugin API and,
// for what the API does not expose (PRs, checks, session titles, last messages), runs
// `orca worktree ps --json`. The API only knows this machine, so paired Orca servers are read
// with `orca environment list` and `orca worktree ps --environment <id>`. Orca Bots come from
// `orca bot list` and `orca bot item list`. The only action it takes is showing a workspace,
// terminal or bot chat when the person clicks a row.
import type { OrcaWorkerApi } from 'orca/worker'
import { execFile } from 'node:child_process'
import path from 'node:path'
import {
  buildSnapshot,
  isRemoteWorkspace,
  mergeSnapshots,
  remoteSnapshot,
  type ApiWorkspace,
  type CliEnvironment,
  type CliWorktree
} from './model'
import { buildBots, type BotData, type CliBot, type CliBotItem } from './bots'
import { createRemoteProbe, REMOTE_LOG_THROTTLE_MS } from './remotes'
import { chatRows, type CliSession } from './model'
import type { Snapshot } from './protocol'

declare const process: { env: Record<string, string | undefined>; execPath: string; platform: string }

/** `PIT_WALL_ORCA_BIN` overrides where `orca` is looked up (the tests point it nowhere). */
function cliCandidates(): string[] {
  const override = process.env.PIT_WALL_ORCA_BIN
  if (override) return [override]
  const candidates: string[] = []
  if (process.platform === 'win32') {
    // On Windows `orca` resolves to the Electron app (Orca.exe), not to the CLI: a plugin worker
    // runs with ELECTRON_RUN_AS_NODE=1, so that binary answers with a node version instead of CLI
    // output. The CLI launcher under resources/bin is the real thing, and it sits next to the
    // running app.
    candidates.push(path.join(path.dirname(process.execPath), 'resources', 'bin', 'orca.exe'))
  }
  candidates.push('orca')
  candidates.push('/Applications/Orca.app/Contents/Resources/bin/orca')
  return candidates
}
const CLI_TIMEOUT_MS = 8000
/** A paired server answers in about half a second; one that takes longer is skipped this round. */
function remoteTimeoutMs(): number {
  return Number(process.env.PIT_WALL_REMOTE_TIMEOUT_MS) || 3000
}
/** The panel refreshes every few seconds; the CLI answer is reused within this window. */
const CLI_CACHE_MS = 4000
const AGENT_CALLS_IN_PARALLEL = 6
/** Bots and their items change slowly next to sessions: one CLI call per bot every this long. */
const BOT_CACHE_MS = 10_000
/** Open items that matter here: the ones waiting on you and the ones with a worker running. */
const BOT_ITEM_STATUSES = 'needs_you,in_progress'

type CliResult = { worktrees: CliWorktree[] | null; error: string | null }

/** Runs `orca <args> --json` and answers its `result`. */
function runOrca<T>(bin: string, args: string[], timeout: number): Promise<T> {
  return new Promise((resolve, reject) => {
    execFile(bin, [...args, '--json'], { timeout, maxBuffer: 32 * 1024 * 1024 }, (error, stdout) => {
      if (error) return reject(error)
      try {
        const parsed = JSON.parse(stdout)
        if (!parsed?.ok) return reject(new Error(parsed?.error?.message ?? `orca ${args.join(' ')} failed`))
        resolve(parsed.result ?? {})
      } catch (e) {
        reject(e)
      }
    })
  })
}

const runCli = (bin: string): Promise<CliWorktree[]> =>
  runOrca<{ worktrees?: CliWorktree[] }>(bin, ['worktree', 'ps'], CLI_TIMEOUT_MS).then((r) => r.worktrees ?? [])

type Remote = { env: CliEnvironment; worktrees: CliWorktree[] }

async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length)
  let next = 0
  const lanes = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++
      out[i] = await fn(items[i])
    }
  })
  await Promise.all(lanes)
  return out
}

export default function activate(orca: OrcaWorkerApi): void {
  let cliCache: { at: number; result: CliResult } | null = null
  let cliInFlight: Promise<CliResult> | null = null
  let workingBin: string | null = null
  /** The paired servers: which ones are down, for how long, and which ones are gone for good. */
  const remoteProbe = createRemoteProbe((message) => orca.log(message))
  /** When the Orca CLI stopped working, so its failure is written about once, not every round. */
  let cliBrokenSince = 0
  /** The same, for the list of paired servers. */
  let envListBrokenSince = 0
  /** The same, for the list of sessions. */
  let agentListBrokenSince = 0

  async function readCli(): Promise<CliResult> {
    let lastError = 'orca not found'
    for (const bin of workingBin ? [workingBin] : cliCandidates()) {
      try {
        const worktrees = await runCli(bin)
        workingBin = bin
        if (cliBrokenSince) {
          cliBrokenSince = 0
          orca.log('orca worktree ps works again')
        }
        return { worktrees, error: null }
      } catch (e) {
        lastError = e instanceof Error ? e.message : String(e)
      }
    }
    workingBin = null
    // A broken CLI is written about once, then every so often: the same line every few seconds
    // makes the log unreadable, and the panel already says that PRs and last messages are missing.
    const now = Date.now()
    if (!cliBrokenSince) {
      cliBrokenSince = now
      orca.log(`orca worktree ps failed: ${lastError}`)
    } else if (now - cliBrokenSince >= REMOTE_LOG_THROTTLE_MS) {
      cliBrokenSince = now
      orca.log(`orca worktree ps still fails: ${lastError}`)
    }
    return { worktrees: null, error: lastError }
  }

  async function cli(): Promise<CliResult> {
    if (cliCache && Date.now() - cliCache.at < CLI_CACHE_MS) return cliCache.result
    cliInFlight ??= readCli().finally(() => (cliInFlight = null))
    const result = await cliInFlight
    cliCache = { at: Date.now(), result }
    return result
  }

  /** Every paired server that answered in time; one that fails or is slow is left out this round. */
  async function readRemotes(): Promise<Remote[]> {
    const bin = workingBin ?? cliCandidates()[0]
    let envs: CliEnvironment[]
    try {
      const result = await runOrca<{ environments?: CliEnvironment[] }>(bin, ['environment', 'list'], remoteTimeoutMs())
      envs = (result.environments ?? []).filter((e) => e?.id && e.id !== 'local' && !remoteProbe.forgotten.has(e.id))
    } catch (e) {
      // Throttled like the other CLI failures: the same line every round is noise.
      const message = e instanceof Error ? e.message : String(e)
      const now = Date.now()
      if (!envListBrokenSince) {
        envListBrokenSince = now
        orca.log(`orca environment list failed: ${message}`)
      } else if (now - envListBrokenSince >= REMOTE_LOG_THROTTLE_MS) {
        envListBrokenSince = now
        orca.log(`orca environment list still fails: ${message}`)
      }
      return []
    }
    // A pairing that was removed is not asked for again, and stops being reported as down.
    remoteProbe.sync(envs.map((e) => ({ id: e.id, name: e.name || e.id })))
    const answers = await Promise.all(
      envs.map((env) =>
        remoteProbe
          .probe({ id: env.id, name: env.name || env.id }, () =>
            runOrca<{ worktrees?: CliWorktree[] }>(
              bin,
              ['worktree', 'ps', '--environment', env.id],
              remoteTimeoutMs()
            )
          )
          .then((r) => (r ? ({ env: { id: env.id, name: env.name || env.id }, worktrees: r.worktrees as CliWorktree[] }) : null))
      )
    )
    return answers.filter((a): a is Remote => a !== null)
  }

  let remoteCache: { at: number; result: Remote[] } | null = null
  let remoteInFlight: Promise<Remote[]> | null = null

  /**
   * Paired servers never hold up the snapshot: once there is an answer, a refresh runs in the
   * background and the last answer is used meanwhile. Only the very first read waits (bounded by the timeout).
   */
  async function remotes(): Promise<Remote[]> {
    if (remoteCache && Date.now() - remoteCache.at < CLI_CACHE_MS) return remoteCache.result
    remoteInFlight ??= readRemotes()
      .then((result) => {
        remoteCache = { at: Date.now(), result }
        return result
      })
      .finally(() => (remoteInFlight = null))
    return remoteCache ? remoteCache.result : remoteInFlight
  }

  /** Every bot on this machine with its open items; a bot whose items can't be read is left out. */
  async function readBots(): Promise<BotData[]> {
    const bin = workingBin ?? cliCandidates()[0]
    let bots: CliBot[]
    try {
      const result = await runOrca<{ bots?: CliBot[] }>(bin, ['bot', 'list'], CLI_TIMEOUT_MS)
      bots = (result.bots ?? []).filter((b) => b?.id && b.name)
    } catch (e) {
      orca.log(`orca bot list failed: ${e instanceof Error ? e.message : String(e)}`)
      return []
    }
    const answers = await Promise.all(
      bots.map((bot) =>
        runOrca<{ items?: CliBotItem[] }>(
          bin,
          ['bot', 'item', 'list', '--bot', bot.name, '--status', BOT_ITEM_STATUSES, '--limit', '100'],
          CLI_TIMEOUT_MS
        )
          .then((r): BotData => ({ bot, items: r.items ?? [] }))
          .catch((e) => {
            orca.log(`items of bot ${bot.name} skipped: ${e instanceof Error ? e.message : String(e)}`)
            return { bot, items: [] }
          })
      )
    )
    return answers
  }

  let botCache: { at: number; result: BotData[] } | null = null
  let botInFlight: Promise<BotData[]> | null = null

  /** Like paired servers: after the first answer, bots refresh in the background and never hold up the snapshot. */
  async function bots(): Promise<BotData[]> {
    if (botCache && Date.now() - botCache.at < BOT_CACHE_MS) return botCache.result
    botInFlight ??= readBots()
      .then((result) => {
        botCache = { at: Date.now(), result }
        return result
      })
      .finally(() => (botInFlight = null))
    return botCache ? botCache.result : botInFlight
  }

  /**
   * Every session Orca runs, read with `orca agent list`: the chats with no terminal of their own,
   * and the terminals the API already knows. A CLI that cannot answer leaves them out.
   */
  async function listSessions(): Promise<CliSession[]> {
    const bin = workingBin ?? cliCandidates()[0]
    try {
      const result = await runOrca<{ agents?: CliSession[] }>(bin, ['agent', 'list'], CLI_TIMEOUT_MS)
      return result.agents ?? []
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e)
      const now = Date.now()
      if (!agentListBrokenSince) {
        agentListBrokenSince = now
        orca.log(`orca agent list failed: ${message}`)
      } else if (now - agentListBrokenSince >= REMOTE_LOG_THROTTLE_MS) {
        agentListBrokenSince = now
        orca.log(`orca agent list still fails: ${message}`)
      }
      return []
    }
  }

  async function workspaces(): Promise<ApiWorkspace[]> {
    const { workspaces } = await orca.host.call('workspace.list', { includeStatus: true })
    return mapLimit(workspaces, AGENT_CALLS_IN_PARALLEL, async (w) => {
      const answer = await orca.host
        .call('agents.list', { workspaceId: w.id })
        .catch(() => ({ agents: [] }))
      return {
        id: w.id,
        kind: w.kind,
        name: w.name,
        project: w.project,
        branch: w.branch,
        status: w.status ?? null,
        agents: answer.agents
      }
    })
  }

  orca.panels.handle('snapshot', async (): Promise<Snapshot> => {
    const [ws, enrichment, paired, botData, sessions] = await Promise.all([
      workspaces(),
      cli(),
      remotes(),
      bots(),
      listSessions()
    ])
    const now = Date.now()
    const local = {
      ...buildSnapshot(ws, enrichment.worktrees, now, enrichment.error),
      bots: buildBots(botData, enrichment.worktrees, now),
      remoteIssues: remoteProbe.issues()
    }
    // Orca's chat sessions have no terminal, so the API leaves them out: they are read with the
    // CLI. The ones the API did show are not repeated, and a bot's own chats stay bots.
    const known = new Set<string>()
    for (const a of [...local.waiting, ...local.working]) {
      known.add(a.sessionId.startsWith('orca_session_id:') ? a.sessionId.slice('orca_session_id:'.length) : a.sessionId)
    }
    const botHomes = new Set(
      (enrichment.worktrees ?? []).filter((w) => w.botHome).map((w) => w.displayName ?? '')
    )
    const chats = chatRows(
      sessions.filter((s) => !botHomes.has(s.workspace ?? '')),
      ws,
      known,
      now
    )
    for (const row of chats) {
      if (row.state === 'working') local.working.push(row)
      else local.waiting.push(row)
    }
    return mergeSnapshots(
      local,
      paired.map((r) => remoteSnapshot(r.env, r.worktrees, now))
    )
  })

  orca.panels.handle('open', async ({ workspaceId, terminalId }) => {
    // Orca has no call yet that shows a paired server's workspace in this window.
    if (isRemoteWorkspace(workspaceId)) return { ok: false }
    if (terminalId) {
      try {
        const { focused } = await orca.host.call('terminal.focus', { terminalId })
        if (focused) return { ok: true }
      } catch (e) {
        orca.log(`terminal.focus failed, opening the workspace: ${String(e)}`)
      }
    }
    await orca.host.call('workspace.open', { workspaceId })
    return { ok: true }
  })

  orca.panels.handle('openBot', async ({ bot, chatId, workspaceId }) => {
    // The bot's home first, so the window shows it; then its chat, made the active tab there.
    if (workspaceId) {
      try {
        await orca.host.call('workspace.open', { workspaceId })
      } catch (e) {
        orca.log(`workspace.open of bot ${bot} failed: ${String(e)}`)
      }
    }
    if (!chatId) return { ok: !!workspaceId }
    try {
      await runOrca(workingBin ?? cliCandidates()[0], ['bot', 'chats', 'open', chatId, '--bot', bot, '--focus'], CLI_TIMEOUT_MS)
      return { ok: true }
    } catch (e) {
      orca.log(`orca bot chats open ${chatId} failed: ${e instanceof Error ? e.message : String(e)}`)
      return { ok: !!workspaceId }
    }
  })
}
