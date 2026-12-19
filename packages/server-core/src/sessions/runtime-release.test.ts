import { describe, expect, it } from 'bun:test'
import {
  ATTENDED_RUNTIME_IDLE_MS,
  UNATTENDED_RUNTIME_IDLE_MS,
  runtimeIdleThresholdMs,
  runtimeReleaseBlocker,
  type RuntimeReleaseState,
} from './runtime-release'

const now = 1_800_000_000_000

/** A chat idle for exactly its threshold, nothing in flight. */
function idle(overrides: Partial<RuntimeReleaseState> = {}): RuntimeReleaseState {
  return {
    hasAgent: true,
    isProcessing: false,
    turnLoopRunning: false,
    isAsyncOperationOngoing: false,
    pendingActivationResend: false,
    autoRetryPending: false,
    authRetryInProgress: false,
    queuedMessages: 0,
    pendingQueueReplays: 0,
    pendingHandoffSummary: false,
    sendInFlight: false,
    runtimeRefreshInFlight: false,
    runningBackgroundTasks: 0,
    archived: false,
    attended: true,
    viewed: false,
    lastActivityAt: now - ATTENDED_RUNTIME_IDLE_MS,
    now,
    ...overrides,
  }
}

describe('idle runtime release', () => {
  it('waits longest for chats, briefly for unattended sessions nobody views, and not at all once archived', () => {
    expect(UNATTENDED_RUNTIME_IDLE_MS).toBeLessThan(ATTENDED_RUNTIME_IDLE_MS)
    expect(runtimeIdleThresholdMs({ archived: false, attended: true, viewed: false })).toBe(ATTENDED_RUNTIME_IDLE_MS)
    expect(runtimeIdleThresholdMs({ archived: false, attended: false, viewed: false })).toBe(UNATTENDED_RUNTIME_IDLE_MS)
    expect(runtimeIdleThresholdMs({ archived: false, attended: false, viewed: true })).toBe(ATTENDED_RUNTIME_IDLE_MS)
    expect(runtimeIdleThresholdMs({ archived: true, attended: true, viewed: true })).toBe(0)
  })

  it('releases a runtime idle for its threshold', () => {
    expect(runtimeReleaseBlocker(idle())).toBeNull()
    expect(runtimeReleaseBlocker(idle({ lastActivityAt: now - ATTENDED_RUNTIME_IDLE_MS + 1 }))).toBe('recently active')
    expect(runtimeReleaseBlocker(idle({ attended: false, lastActivityAt: now - UNATTENDED_RUNTIME_IDLE_MS }))).toBeNull()
    expect(runtimeReleaseBlocker(idle({ attended: false, lastActivityAt: now - UNATTENDED_RUNTIME_IDLE_MS + 1 }))).toBe('recently active')
    expect(runtimeReleaseBlocker(idle({ archived: true, lastActivityAt: now }))).toBeNull()
  })

  it('keeps the runtime while anything still needs it, however long the session has been idle', () => {
    const cases: Array<[Partial<RuntimeReleaseState>, string]> = [
      [{ hasAgent: false }, 'no runtime'],
      [{ isProcessing: true }, 'turn running'],
      [{ turnLoopRunning: true }, 'turn still draining'],
      [{ sendInFlight: true }, 'send in flight'],
      [{ queuedMessages: 1 }, 'queued messages'],
      [{ pendingQueueReplays: 1 }, 'queued messages'],
      [{ pendingActivationResend: true }, 'turn about to restart'],
      [{ autoRetryPending: true }, 'turn about to restart'],
      [{ authRetryInProgress: true }, 'turn about to restart'],
      [{ isAsyncOperationOngoing: true }, 'async operation'],
      [{ pendingHandoffSummary: true }, 'handoff summary'],
      [{ runtimeRefreshInFlight: true }, 'runtime refresh'],
      [{ runningBackgroundTasks: 1 }, 'background tasks running'],
    ]
    for (const [overrides, reason] of cases) {
      expect(runtimeReleaseBlocker(idle({ archived: true, lastActivityAt: 0, ...overrides }))).toBe(reason)
    }
  })
})
