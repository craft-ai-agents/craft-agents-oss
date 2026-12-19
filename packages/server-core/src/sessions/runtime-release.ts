/**
 * When an idle session's agent runtime is released: its Claude CLI or Pi subprocess, its MCP
 * connections (stdio source servers included) and its pool server.
 *
 * A released session is in the state of one loaded from disk at startup (`managed.agent === null`),
 * which every path handles: its next message creates the runtime again and resumes the SDK session.
 * Before this, a runtime lived until its session was deleted or the app exited, so a headless
 * server running hourly automations kept one `claude` process per run until it ran out of memory.
 */

/** Chats: the user may come back, and a released runtime adds a few seconds of startup to the next message. */
export const ATTENDED_RUNTIME_IDLE_MS = 30 * 60_000

/**
 * Automation, task-run, `craft run`, hidden and mini sessions that no client is viewing. Not zero:
 * work after the turn (labels, outcome, title) settles first, and a reply through a messaging
 * channel within a few minutes still finds the runtime up.
 */
export const UNATTENDED_RUNTIME_IDLE_MS = 5 * 60_000

/** How often SessionManager looks for idle runtimes to release. */
export const RUNTIME_RELEASE_SWEEP_MS = 60_000

/** What the release decision reads from a session (SessionManager.runtimeReleaseState). */
export interface RuntimeReleaseState {
  hasAgent: boolean
  /** The session's own flag: a keep-alive Claude agent reports `isProcessing()` while idle. */
  isProcessing: boolean
  /**
   * A turn loop still iterates the agent's chat() (a handoff or a forced stop ends processing
   * before it settles). Destroying the agent then ends its stream early, which a Claude agent
   * takes for a failed resume: it clears the SDK session and retries.
   */
  turnLoopRunning: boolean
  isAsyncOperationOngoing: boolean
  pendingActivationResend: boolean
  autoRetryPending: boolean
  authRetryInProgress: boolean
  queuedMessages: number
  pendingQueueReplays: number
  pendingHandoffSummary: boolean
  /** A send holds or awaits the session's admission slot (it is about to use the runtime). */
  sendInFlight: boolean
  runtimeRefreshInFlight: boolean
  /**
   * Background agents, Workflows, shells and monitors still running in the runtime. They also
   * cover a background agent waiting on a permission prompt; an open prompt alone keeps nothing,
   * since a prompt a Stop left behind never expires.
   */
  runningBackgroundTasks: number
  archived: boolean
  /** isAttendedSession: not an automation, task-run, `craft run`, hidden or mini session. */
  attended: boolean
  /** A client is viewing the session. */
  viewed: boolean
  /** Last turn start or end, agent event, or agent creation. */
  lastActivityAt: number
  now: number
}

/** How long the session must have been idle before its runtime is released. */
export function runtimeIdleThresholdMs(state: Pick<RuntimeReleaseState, 'archived' | 'attended' | 'viewed'>): number {
  if (state.archived) return 0
  if (!state.attended && !state.viewed) return UNATTENDED_RUNTIME_IDLE_MS
  return ATTENDED_RUNTIME_IDLE_MS
}

/** Why the session's runtime must stay up now, or null when it may be released. */
export function runtimeReleaseBlocker(state: RuntimeReleaseState): string | null {
  if (!state.hasAgent) return 'no runtime'
  if (state.isProcessing) return 'turn running'
  if (state.turnLoopRunning) return 'turn still draining'
  if (state.sendInFlight) return 'send in flight'
  if (state.queuedMessages > 0 || state.pendingQueueReplays > 0) return 'queued messages'
  if (state.pendingActivationResend || state.autoRetryPending || state.authRetryInProgress) return 'turn about to restart'
  if (state.isAsyncOperationOngoing) return 'async operation'
  if (state.pendingHandoffSummary) return 'handoff summary'
  if (state.runtimeRefreshInFlight) return 'runtime refresh'
  // Ending the runtime ends these: keep-alive exists so they outlive the turn
  if (state.runningBackgroundTasks > 0) return 'background tasks running'
  if (state.now - state.lastActivityAt < runtimeIdleThresholdMs(state)) return 'recently active'
  return null
}
