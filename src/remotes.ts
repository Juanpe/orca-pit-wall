// How the paired Orca servers are doing. A server that is not answering is written about once and
// then only every so often, so a machine that is off does not fill the log with the same line every
// few seconds. The panel is told about it instead: its sessions are left out, and it says so.

/** A paired Orca server that is not answering. */
export type RemoteHealth = {
  id: string
  name: string
  /** What the CLI said the last time, e.g. "Could not connect to the remote Orca runtime." */
  error: string
  /** Since when it stopped answering (ms epoch). */
  since: number
  /** How many times it has been asked and did not answer. */
  failures: number
  /** When the last line about it was written (ms epoch). */
  lastLoggedAt: number
}

/** What to write about a failure: the first one, a repeat once the throttle passed, or nothing. */
export type FailureLog = 'first' | 'repeat' | null

/** How long a failing server stays quiet after its first line. */
export const REMOTE_LOG_THROTTLE_MS = 5 * 60 * 1000

/**
 * A server that is gone: Orca does not know it any more. Its error says so, and it is not asked
 * again, so a pairing that was removed stops filling the log.
 */
export function isGoneError(message: string): boolean {
  return /unknown environment|no such environment|environment .* not found|is not paired/i.test(message)
}

/**
 * A server that did not answer. The first failure is written about, later ones only once the
 * throttle has passed, and the server's trouble is remembered so the panel can say so.
 */
export function noteFailure(
  health: Map<string, RemoteHealth>,
  env: { id: string; name: string },
  error: string,
  now: number,
  throttleMs: number = REMOTE_LOG_THROTTLE_MS
): { issue: RemoteHealth; log: FailureLog } {
  const known = health.get(env.id)
  if (!known) {
    const issue: RemoteHealth = {
      id: env.id,
      name: env.name,
      error,
      since: now,
      failures: 1,
      lastLoggedAt: now
    }
    health.set(env.id, issue)
    return { issue, log: 'first' }
  }
  known.failures += 1
  known.error = error
  known.name = env.name
  if (now - known.lastLoggedAt >= throttleMs) {
    known.lastLoggedAt = now
    return { issue: known, log: 'repeat' }
  }
  return { issue: known, log: null }
}

/**
 * A server that answered again. Answers true when it had been failing, so the caller can say that
 * it is back.
 */
export function noteSuccess(health: Map<string, RemoteHealth>, id: string): boolean {
  return health.delete(id)
}

/** The servers that are not answering, for the panel. */
export function failingRemotes(health: Map<string, RemoteHealth>): RemoteHealth[] {
  return [...health.values()].sort((a, b) => a.since - b.since)
}

/** A paired server, as `orca environment list` gives it. */
export type RemoteEnv = { id: string; name: string }

/** Asks one server for its worktrees. */
export type RemoteFetch = (env: RemoteEnv) => Promise<{ worktrees?: unknown[] }>

/**
 * Keeps track of the paired servers: which ones are down, for how long, and which ones are gone
 * for good. The worker hands it the list of paired servers and then asks each one in turn.
 */
export function createRemoteProbe(log: (message: string) => void, now: () => number = Date.now) {
  /** The servers that are not answering right now. */
  const health = new Map<string, RemoteHealth>()
  /** Every server seen so far, so one that disappears can be noticed. */
  const known = new Map<string, string>()
  /** Pairings Orca does not know any more: they are not asked for again. */
  const forgotten = new Set<string>()

  /** Tells the probe which servers are paired now; one that is gone is forgotten. */
  function sync(envs: RemoteEnv[]): void {
    const listed = new Set(envs.map((e) => e.id))
    for (const id of [...known.keys()]) {
      if (listed.has(id)) continue
      known.delete(id)
      if (health.delete(id)) log(`paired server ${id} is not paired any more; forgetting it`)
    }
    for (const env of envs) known.set(env.id, env.name)
  }

  /** Asks one server. It answers with its worktrees, or with nothing when it does not answer. */
  async function probe(env: RemoteEnv, fetch: RemoteFetch): Promise<{ worktrees: unknown[] } | null> {
    const name = env.name || env.id
    try {
      const answer = await fetch(env)
      if (noteSuccess(health, env.id)) log(`paired server ${name} is back`)
      return { worktrees: answer.worktrees ?? [] }
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e)
      // Orca does not know this server any more: stop asking, and stop reporting it as down.
      if (isGoneError(message)) {
        if (!forgotten.has(env.id)) {
          forgotten.add(env.id)
          known.delete(env.id)
          health.delete(env.id)
          log(`paired server ${name} is not paired any more; forgetting it`)
        }
        return null
      }
      const { issue, log: what } = noteFailure(health, { id: env.id, name }, message, now())
      if (what === 'first') {
        log(`paired server ${name} is not answering: ${message} (its sessions are left out)`)
      } else if (what === 'repeat') {
        log(`paired server ${name} still is not answering (${issue.failures} tries): ${message}`)
      }
      return null
    }
  }

  /** The servers that are not answering, for the panel. */
  function issues(): RemoteHealth[] {
    return failingRemotes(health)
  }

  return { sync, probe, issues, health, known, forgotten }
}
